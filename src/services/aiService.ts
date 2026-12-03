export type AIProvider = 'colab' | 'deepgram' | 'gemini' | 'groq' | 'openai';

export interface AISettings {
  provider: AIProvider;
  apiKey: string;
  baseUrl?: string;
  customModel?: string;
}

export interface ColabHealthInfo {
  status: string;
  provider: string;
  device: string;
  compute_type: string;
  gpu_name: string | null;
  vram_total_mb: number | null;
  whisper_model: string;
  model_loaded: boolean;
  ollama_available: boolean;
  ollama_models: string[];
}

export interface WhisperSegmentTiming {
  text: string;
  startTime: number;
  endTime: number;
}

export interface AIResponse {
  success: boolean;
  result?: string;
  segments?: WhisperSegmentTiming[];
  error?: string;
}

export const DEFAULT_MODELS: Record<AIProvider, string[]> = {
  colab: [
    'large-v3-turbo',
    'large-v3',
    'medium',
    'small',
    'base',
  ],
  deepgram: [
    'nova-2',
  ],
  groq: [
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'llama-3.1-70b-versatile',
    'mixtral-8x7b-32768',
    'whisper-large-v3-turbo',
  ],
  gemini: [
    'gemini-1.5-flash',
    'gemini-1.5-flash-latest',
    'gemini-1.5-pro',
    'gemini-2.0-flash',
  ],
  openai: [
    'gpt-4o-mini',
    'gpt-4o',
    'gpt-3.5-turbo',
    'whisper-1',
  ],
};

export function resolveColabBaseUrl(baseUrl?: string): string {
  const cleaned = (baseUrl || '').trim().replace(/\/+$/, '');
  if (cleaned) return cleaned;
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export async function checkColabHealth(baseUrl?: string): Promise<ColabHealthInfo | null> {
  const url = resolveColabBaseUrl(baseUrl);
  if (!url) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`${url}/health`, {
      headers: { 'ngrok-skip-browser-warning': 'true' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.provider === 'colab') {
      return data as ColabHealthInfo;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch available models dynamically from provider API
 */
export async function fetchAvailableModels(provider: AIProvider, apiKey: string): Promise<string[]> {
  if (provider === 'colab') return DEFAULT_MODELS.colab;
  const cleanKey = apiKey.trim();
  if (!cleanKey) return DEFAULT_MODELS[provider];

  try {
    if (provider === 'groq') {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${cleanKey}` },
      });
      if (res.ok) {
        const data = await res.json();
        const ids: string[] = (data.data || []).map((m: any) => m.id);
        if (ids.length > 0) return ids.sort();
      }
    } else if (provider === 'gemini') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${cleanKey}`);
      if (res.ok) {
        const data = await res.json();
        const ids: string[] = (data.models || [])
          .filter((m: any) => m.supportedGenerationMethods?.includes('generateContent'))
          .map((m: any) => m.name.replace(/^models\//, ''));
        if (ids.length > 0) return ids.sort();
      }
    } else if (provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${cleanKey}` },
      });
      if (res.ok) {
        const data = await res.json();
        const ids: string[] = (data.data || [])
          .map((m: any) => m.id)
          .filter((id: string) => id.startsWith('gpt-') || id.includes('whisper'));
        if (ids.length > 0) return ids.sort();
      }
    }
  } catch (err) {
    console.warn('Error fetching dynamic models, using fallback list:', err);
  }

  return DEFAULT_MODELS[provider];
}

/**
 * Detect AI provider from API key format
 */
export function detectProviderFromKey(apiKey: string): AIProvider | null {
  const trimmed = apiKey.trim();
  if (trimmed.startsWith('gsk_')) return 'groq';
  if (trimmed.startsWith('AIzaSy')) return 'gemini';
  if (trimmed.startsWith('sk-') && !trimmed.startsWith('gsk_')) return 'openai';
  if (/^[a-f0-9]{40}$/i.test(trimmed)) return 'deepgram';
  return null;
}

/**
 * Convert Blob to Base64 (without data: prefix)
 */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const base64 = result.split(',')[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * Known Whisper subtitle hallucinations that appear during silence or low-energy audio
 */
const WHISPER_HALLUCINATION_PATTERNS: RegExp[] = [
  /^terima\s+kasih\s+(telah|sudah)\s+menonton[.!?\s]*$/i,
  /^jangan\s+lupa\s+(like|subscribe|komen|share)[.!?\s]*$/i,
  /^(subtitel|subtitle|transkrip)\s+(oleh|by)\b.*$/i,
  /^diterjemahkan\s+oleh\b.*$/i,
  /^sampai\s+jumpa\s+di\s+video\s+berikutnya[.!?\s]*$/i,
  /^thank\s+you\s+for\s+watching[.!?\s]*$/i,
  /^please\s+subscribe[.!?\s]*$/i,
  /^selamat\s+menikmati[.!?\s]*$/i,
  /^musik[.!?\s]*$/i,
  /^\[.*?(musik|music|applause|tertawa|hening).*?\]$/i,
];

/**
 * Cleans and filters Whisper output:
 * - Removes subtitle hallucinations on silent frames
 * - Strips accidental prompt echoes
 * - Collapses degenerate repetitive loops (e.g. "iya iya iya iya iya")
 */
export function filterWhisperHallucinations(rawText: string): string {
  if (!rawText) return '';
  let text = rawText.trim();

  // Remove accidental echo of our natural primer
  text = text
    .replace(
      /Baik,\s*untuk\s*rapat\s*proyek,\s*pengadaan,\s*ERP,\s*evaluasi\s*teknis\s*vendor[^.?!]*[.?!]\s*/gi,
      ''
    )
    .trim();

  if (!text) return '';

  // Check whole-line hallucination patterns
  for (const pattern of WHISPER_HALLUCINATION_PATTERNS) {
    if (pattern.test(text)) {
      return '';
    }
  }

  // Filter sentence by sentence
  const sentences = text
    .replace(/([.?!])\s+/g, '$1\n')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => {
      if (!s || s.length < 2) return false;
      for (const pattern of WHISPER_HALLUCINATION_PATTERNS) {
        if (pattern.test(s)) return false;
      }
      return true;
    })
    .map((s) => {
      // Collapse degenerate consecutive word loops (e.g. word repeated > 4 times in a row)
      return s.replace(/\b(\w+)(?:\s+\1){4,}\b/gi, '$1');
    });

  return sentences.join('\n');
}

/**
 * Format raw transcript text into neat sentence lines
 */
export function formatIntoSentenceLines(rawText: string): string {
  return filterWhisperHallucinations(rawText);
}

/**
 * Call Google Gemini API (Text) with version & model fallbacks
 */
async function callGemini(apiKey: string, prompt: string, model: string = 'gemini-1.5-flash'): Promise<string> {
  const attempts = [
    { ver: 'v1beta', model: model },
    { ver: 'v1beta', model: 'gemini-1.5-flash-latest' },
    { ver: 'v1beta', model: 'gemini-2.0-flash' },
    { ver: 'v1', model: 'gemini-1.5-flash' },
  ];

  let lastError = '';
  for (const attempt of attempts) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/${attempt.ver}/models/${attempt.model}:generateContent?key=${apiKey}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: prompt }],
            },
          ],
          generationConfig: {
            temperature: 0.2,
          },
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text.trim();
      } else {
        const errorData = await response.json().catch(() => ({}));
        lastError = errorData.error?.message || `${response.status} ${response.statusText}`;
      }
    } catch (e: any) {
      lastError = e.message;
    }
  }

  throw new Error(lastError || 'Gagal memproses permintaan teks dengan Gemini.');
}

/**
 * Call Gemini Audio Multimodal with fallbacks
 */
async function callGeminiAudio(
  apiKey: string,
  base64Audio: string,
  mimeType: string,
  contextPrompt?: string
): Promise<string> {
  const attempts = [
    { ver: 'v1beta', model: 'gemini-1.5-flash' },
    { ver: 'v1beta', model: 'gemini-1.5-flash-latest' },
    { ver: 'v1beta', model: 'gemini-2.0-flash' },
    { ver: 'v1', model: 'gemini-1.5-flash' },
  ];

  const contextHint = contextPrompt
    ? ` Konteks kalimat sebelumnya: "${contextPrompt.slice(-200)}".`
    : '';

  let lastError = '';
  for (const attempt of attempts) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/${attempt.ver}/models/${attempt.model}:generateContent?key=${apiKey}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  inlineData: {
                    mimeType: mimeType || 'audio/webm',
                    data: base64Audio,
                  },
                },
                {
                  text: `Transkripsikan audio percakapan Bahasa Indonesia ini ke dalam teks secara 100% akurat sesuai yang diucapkan. Pertahankan istilah proyek/teknis (seperti Internal Project, RFQ, PO, PR, PB, ETA, EPC, RKM, AJG, vendor, evaluasi teknis, rework, database, backend, API) dan tanda baca yang lengkap.${contextHint} Jika audio hanya berisi hening/kebisingan tanpa ucapan manusia, keluarkan string kosong. Keluarkan HANYA teks hasil transkripsinya saja tanpa penjelasan apapun.`,
                },
              ],
            },
          ],
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text.trim();
      } else {
        const errorData = await response.json().catch(() => ({}));
        lastError = errorData.error?.message || `${response.status} ${response.statusText}`;
      }
    } catch (e: any) {
      lastError = e.message;
    }
  }

  throw new Error(lastError || 'Gagal memproses audio dengan Gemini.');
}

function parseWhisperVerboseJson(data: any): {
  result: string;
  segments?: WhisperSegmentTiming[];
} {
  const parsedSegments: WhisperSegmentTiming[] = [];
  if (Array.isArray(data?.segments)) {
    for (const seg of data.segments) {
      const cleanSegText = formatIntoSentenceLines(seg.text || '');
      if (!cleanSegText) continue;
      const lines = cleanSegText.split('\n').filter(Boolean);
      const segStart = typeof seg.start === 'number' ? seg.start : 0;
      const segEnd = typeof seg.end === 'number' ? seg.end : segStart + 2;
      const dur = Math.max(0.4, segEnd - segStart);
      lines.forEach((line, idx) => {
        const subStart = segStart + (dur * idx) / lines.length;
        const subEnd = segStart + (dur * (idx + 1)) / lines.length;
        parsedSegments.push({
          text: line,
          startTime: Number(subStart.toFixed(1)),
          endTime: Number(subEnd.toFixed(1)),
        });
      });
    }
  }

  const finalResult =
    parsedSegments.length > 0
      ? parsedSegments.map((s) => s.text).join('\n')
      : formatIntoSentenceLines(data?.text?.trim() || '');

  return {
    result: finalResult,
    segments: parsedSegments.length > 0 ? parsedSegments : undefined,
  };
}

/**
 * Call OpenAI-compatible API (Groq, OpenAI, Colab Ollama proxy) for text
 */
async function callOpenAICompatible(
  endpoint: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  extraHeaders?: Record<string, string>
): Promise<string> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(extraHeaders || {}),
    },
    body: JSON.stringify({
      model: model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.2,
    }),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error?.message || `API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error('Tidak ada respon teks dari penyedia AI.');
  }
  return text.trim();
}

/**
 * Transcribe Audio using Whisper AI (Colab GPU / Groq / OpenAI / Deepgram / Gemini)
 */
export async function transcribeAudio(
  settings: AISettings,
  audioBlob: Blob,
  language: string = 'id-ID',
  contextPrompt?: string
): Promise<AIResponse> {
  const isColab = settings.provider === 'colab';
  if (!isColab && (!settings.apiKey || !settings.apiKey.trim())) {
    return {
      success: false,
      error: 'API Key belum diatur. Masukkan API Key di menu Pengaturan untuk mengaktifkan Whisper AI.',
    };
  }

  if (!audioBlob || audioBlob.size === 0) {
    return {
      success: false,
      error: 'Rekaman audio kosong atau tidak terdeteksi.',
    };
  }

  const provider: AIProvider = isColab
    ? 'colab'
    : detectProviderFromKey(settings.apiKey) || settings.provider;
  const langCode = language.startsWith('id') ? 'id' : 'en';

  // Whisper decoder conditioning prompt: written as natural preceding sentences (NOT meta-instructions)
  // so Whisper adopts Indonesian punctuation, conversational particles, and enterprise/technical terms seamlessly.
  const NATURAL_DOMAIN_PRIMER =
    'Baik, untuk rapat proyek, pengadaan, ERP, evaluasi teknis vendor, Internal Project, RFQ, PO, PR, PB, ETA, PIC, SOP, PPN, EPC RKM, AJG, database, backend, dan API, gimana progresnya dari sisi Pak Ami?';

  const cleanTail = contextPrompt ? contextPrompt.trim().replace(/\s+/g, ' ').slice(-220) : '';
  const finalPrompt = cleanTail ? `${NATURAL_DOMAIN_PRIMER} ${cleanTail}` : NATURAL_DOMAIN_PRIMER;

  const fileName =
    (audioBlob as any).name ||
    (audioBlob.type?.includes('mp3')
      ? 'audio.mp3'
      : audioBlob.type?.includes('wav')
        ? 'audio.wav'
        : audioBlob.type?.includes('m4a')
          ? 'audio.m4a'
          : audioBlob.type?.includes('ogg')
            ? 'audio.ogg'
            : audioBlob.type?.includes('mp4')
              ? 'audio.mp4'
              : 'audio.webm');

  try {
    if (provider === 'colab') {
      const colabUrl = resolveColabBaseUrl(settings.baseUrl);
      if (!colabUrl) {
        throw new Error('URL server Colab GPU belum diisi di Pengaturan.');
      }

      const model =
        settings.customModel && DEFAULT_MODELS.colab.includes(settings.customModel)
          ? settings.customModel
          : DEFAULT_MODELS.colab[0];

      const formData = new FormData();
      formData.append('file', audioBlob, fileName);
      formData.append('model', model);
      formData.append('language', langCode);
      formData.append('response_format', 'verbose_json');
      formData.append('temperature', '0');
      formData.append('prompt', finalPrompt);

      const response = await fetch(`${colabUrl}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: {
          'ngrok-skip-browser-warning': 'true',
        },
        body: formData,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          errorData.detail || errorData.error?.message || `Colab Whisper error: ${response.status}`
        );
      }

      const data = await response.json();
      const parsed = parseWhisperVerboseJson(data);
      return {
        success: true,
        result: parsed.result,
        segments: parsed.segments,
      };
    } else if (provider === 'groq') {
      const formData = new FormData();
      formData.append('file', audioBlob, fileName);
      formData.append('model', 'whisper-large-v3-turbo');
      formData.append('language', langCode);
      formData.append('response_format', 'verbose_json');
      formData.append('temperature', '0');
      formData.append('prompt', finalPrompt);

      const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiKey.trim()}`,
        },
        body: formData,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error?.message || `Groq Whisper error: ${response.status}`);
      }

      const data = await response.json();
      const parsed = parseWhisperVerboseJson(data);
      return {
        success: true,
        result: parsed.result,
        segments: parsed.segments,
      };
    } else if (provider === 'openai') {
      const formData = new FormData();
      formData.append('file', audioBlob, fileName);
      formData.append('model', 'whisper-1');
      formData.append('language', langCode);
      formData.append('response_format', 'verbose_json');
      formData.append('temperature', '0');
      formData.append('prompt', finalPrompt);

      const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiKey.trim()}`,
        },
        body: formData,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error?.message || `OpenAI Whisper error: ${response.status}`);
      }

      const data = await response.json();
      const parsed = parseWhisperVerboseJson(data);
      return {
        success: true,
        result: parsed.result,
        segments: parsed.segments,
      };
    } else if (provider === 'deepgram') {
      const dgUrl = `https://api.deepgram.com/v1/listen?model=nova-2&language=${langCode}&smart_format=true&punctuate=true&diarize=true&utterances=true`;
      const response = await fetch(dgUrl, {
        method: 'POST',
        headers: {
          Authorization: `Token ${settings.apiKey.trim()}`,
          'Content-Type': audioBlob.type || 'audio/webm',
        },
        body: audioBlob,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.err_msg || errorData.message || `Deepgram error: ${response.status}`);
      }

      const data = await response.json();
      const parsedSegments: WhisperSegmentTiming[] = [];
      const utterances = data.results?.utterances;
      if (Array.isArray(utterances) && utterances.length > 0) {
        for (const utt of utterances) {
          const text = (utt.transcript || '').trim();
          if (!text) continue;
          const speakerPrefix =
            typeof utt.speaker === 'number' ? `[Pembicara ${utt.speaker + 1}]: ` : '';
          parsedSegments.push({
            text: `${speakerPrefix}${text}`,
            startTime: Number((utt.start || 0).toFixed(1)),
            endTime: Number((utt.end || (utt.start || 0) + 1.5).toFixed(1)),
          });
        }
      }

      const fallbackText =
        data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || '';
      const finalResult =
        parsedSegments.length > 0
          ? parsedSegments.map((s) => s.text).join('\n')
          : formatIntoSentenceLines(fallbackText);

      return {
        success: true,
        result: finalResult,
        segments: parsedSegments.length > 0 ? parsedSegments : undefined,
      };
    } else if (provider === 'gemini') {
      const base64Audio = await blobToBase64(audioBlob);
      const mime = audioBlob.type || 'audio/webm';
      const text = await callGeminiAudio(settings.apiKey.trim(), base64Audio, mime, cleanTail);
      return { success: true, result: formatIntoSentenceLines(text || '') };
    }

    return {
      success: false,
      error: 'Provider AI tidak didukung untuk transkripsi audio.',
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Gagal memproses audio dengan Whisper AI.',
    };
  }
}

/**
 * Main AI text operations dispatcher
 */
export async function executeAITask(
  settings: AISettings,
  taskType: 'polish' | 'summarize' | 'actions' | 'speakers',
  transcriptText: string
): Promise<AIResponse> {
  const isColab = settings.provider === 'colab';
  if (!isColab && (!settings.apiKey || !settings.apiKey.trim())) {
    return {
      success: false,
      error: 'API Key belum diisi. Silakan masukkan API Key di menu Pengaturan.',
    };
  }

  if (!transcriptText || !transcriptText.trim()) {
    return {
      success: false,
      error: 'Teks transkrip masih kosong untuk diproses oleh AI.',
    };
  }

  const provider: AIProvider = isColab
    ? 'colab'
    : detectProviderFromKey(settings.apiKey) || settings.provider;

  let promptInstruction = '';
  if (taskType === 'speakers') {
    promptInstruction = `Kamu adalah asisten analisis transkrip percakapan tingkat tinggi. Tugasmu adalah menganalisis transkrip percakapan berikut dan memisahkan setiap giliran bicara pembicara (Speaker Diarization):
1. Deteksi pergantian orang yang berbicara (dialog tanya-jawab, tanggapan singkat seperti 'Oh oke', 'Heeh itu...', atau peralihan topik).
2. Deteksi nama pembicara jika ada nama orang yang dipanggil atau disebutkan dalam konteks percakapan (misalnya 'Pak Ami', 'Pak Bagus', 'Bu Ayu', 'Mas Arya', dll).
3. Jika nama orang belum bisa dipastikan 100%, gunakan label pembicara yang konsisten seperti:
   **[Pembicara A]** dan **[Pembicara B]** (atau Pembicara 1, Pembicara 2).
4. Tuliskan setiap giliran bicara di baris baru terpisah dengan format:
   **[Nama Pembicara]:** Kalimat yang diucapkan...
5. Perbaiki tanda baca dan istilah yang salah dengar secara kontekstual tanpa mengubah makna asli kalimat.
6. JANGAN tambahkan penjelasan atau kata pengantar apapun, langsung keluarkan hasil dialog yang sudah dipisah.`;
  } else if (taskType === 'polish') {
    promptInstruction = `Kamu adalah asisten editor transkrip rapat profesional. Tugasmu adalah merapikan transkrip suara lisan berikut:
1. Pertahankan kelengkapan kalimat 1:1 sesuai yang diucapkan pembicara (jangan meringkas atau membuang kalimat).
2. Perbaiki kata/istilah yang salah dengar oleh mesin pengenal suara berdasarkan konteks kalimat (misal homofon istilah proyek, singkatan seperti RFQ, ETA, EPC, RKM, PO, PR, nama orang, atau istilah teknis).
3. Tambahkan tanda baca yang akurat (titik, koma, tanda tanya, huruf kapital) dan pisahkan per kalimat/baris dialog dengan rapi.
4. JANGAN tambahkan penjelasan atau kata pengantar apapun, langsung keluarkan hasil transkrip yang sudah rapi.`;
  } else if (taskType === 'summarize') {
    promptInstruction = `Kamu adalah asisten notulensi profesional. Berikan ringkasan eksekutif yang terstruktur dan padat dari transkrip berikut:
1. Buat paragraf ringkasan umum (Overview).
2. Buat poin-poin utama yang dibahas (Key Highlights).
3. Gunakan Bahasa Indonesia yang jelas, profesional, dan to-the-point.`;
  } else if (taskType === 'actions') {
    promptInstruction = `Kamu adalah asisten manajemen proyek. Dari transkrip berikut, ekstrak seluruh:
1. Daftar Tugas / Action Items yang harus dikerjakan (sertakan penanggung jawab/PIC jika disebutkan).
2. Keputusan penting (Key Decisions) yang disepakati.
3. Gunakan format checklist yang rapi (misal: - [ ] Tugas...). Jika tidak ada tugas eksplisit, tuliskan simpulan tindak lanjut logis.`;
  }

  const fullPrompt = `${promptInstruction}\n\n--- TEKS TRANSKRIP ---\n${transcriptText}`;

  try {
    let resultText = '';
    if (provider === 'colab') {
      const colabUrl = resolveColabBaseUrl(settings.baseUrl);
      if (!colabUrl) {
        throw new Error('URL server Colab GPU belum diisi di Pengaturan.');
      }
      resultText = await callOpenAICompatible(
        `${colabUrl}/v1/chat/completions`,
        'colab',
        'qwen2.5:7b',
        'Kamu adalah asisten cerdas pemrosesan transkrip dialog Bahasa Indonesia.',
        fullPrompt,
        { 'ngrok-skip-browser-warning': 'true' }
      );
    } else if (provider === 'gemini') {
      const model = settings.customModel || 'gemini-1.5-flash';
      resultText = await callGemini(settings.apiKey.trim(), fullPrompt, model);
    } else if (provider === 'groq') {
      const candidates = [
        'llama-3.3-70b-versatile',
        settings.customModel || 'llama-3.3-70b-versatile',
        'llama-3.1-8b-instant',
        'mixtral-8x7b-32768',
      ];
      const uniqueCandidates = Array.from(new Set(candidates.filter(Boolean)));
      let groqErr = '';
      for (const m of uniqueCandidates) {
        try {
          resultText = await callOpenAICompatible(
            'https://api.groq.com/openai/v1/chat/completions',
            settings.apiKey.trim(),
            m,
            'Kamu adalah asisten cerdas pemrosesan transkrip dialog Bahasa Indonesia.',
            fullPrompt
          );
          if (resultText) break;
        } catch (e: any) {
          groqErr = e.message;
          if (
            e.message?.includes('does not exist') ||
            e.message?.includes('model_not_found') ||
            e.message?.includes('404') ||
            e.message?.includes('whisper')
          ) {
            continue;
          }
          throw e;
        }
      }
      if (!resultText) throw new Error(groqErr || 'Gagal memproses dengan model Groq.');
    } else if (provider === 'openai') {
      const model =
        settings.customModel && !settings.customModel.includes('whisper')
          ? settings.customModel
          : 'gpt-4o-mini';
      resultText = await callOpenAICompatible(
        'https://api.openai.com/v1/chat/completions',
        settings.apiKey.trim(),
        model,
        'Kamu adalah asisten cerdas pemrosesan transkrip dialog Bahasa Indonesia.',
        fullPrompt
      );
    }

    return { success: true, result: resultText };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || 'Terjadi kesalahan saat memproses permintaan AI.',
    };
  }
}
