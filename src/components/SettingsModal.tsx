import React, { useState, useEffect } from 'react';
import {
  X,
  Key,
  ShieldCheck,
  ExternalLink,
  Save,
  CheckCircle2,
  Cpu,
  Loader2,
  AlertCircle,
  Link2,
} from 'lucide-react';
import {
  type AIProvider,
  type AISettings,
  type ColabHealthInfo,
  detectProviderFromKey,
  checkColabHealth,
  resolveColabBaseUrl,
  DEFAULT_MODELS,
} from '../services/aiService';
import { getSetting, setSetting } from '../db';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose, onSaved }) => {
  const [provider, setProvider] = useState<AIProvider>('groq');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [customModel, setCustomModel] = useState('large-v3-turbo');
  const [testingColab, setTestingColab] = useState(false);
  const [colabHealth, setColabHealth] = useState<ColabHealthInfo | null>(null);
  const [colabTestError, setColabTestError] = useState('');
  const [savedSuccess, setSavedSuccess] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    (async () => {
      const saved = await getSetting<AISettings>('ai_settings', {
        provider: 'groq',
        apiKey: '',
      });
      if (!active) return;
      const prov = saved.provider || 'groq';
      setProvider(prov);
      setApiKey(saved.apiKey || '');
      setBaseUrl(saved.baseUrl || '');
      setCustomModel(saved.customModel || DEFAULT_MODELS[prov][0]);
      setSavedSuccess(false);
      setColabHealth(null);
      setColabTestError('');
    })();
    return () => {
      active = false;
    };
  }, [isOpen]);

  const handleKeyChange = (val: string) => {
    setApiKey(val);
    const detected = detectProviderFromKey(val);
    if (detected && detected !== provider) {
      setProvider(detected);
    }
  };

  const handleProviderSelect = (newProv: AIProvider) => {
    setProvider(newProv);
    setColabHealth(null);
    setColabTestError('');
    if (newProv === 'colab') {
      setCustomModel((prev) =>
        DEFAULT_MODELS.colab.includes(prev) ? prev : DEFAULT_MODELS.colab[0]
      );
    }
  };

  const handleTestColab = async () => {
    setTestingColab(true);
    setColabTestError('');
    setColabHealth(null);

    const targetUrl = resolveColabBaseUrl(baseUrl);
    const info = await checkColabHealth(targetUrl);
    setTestingColab(false);

    if (info) {
      setColabHealth(info);
      if (!baseUrl.trim() && targetUrl) {
        setBaseUrl(targetUrl);
      }
    } else {
      setColabTestError(
        'Gagal terhubung ke server Colab GPU. Pastikan `bash colab/start_colab.sh` aktif dan URL sesuai.'
      );
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (provider === 'colab') {
      const cleanUrl = resolveColabBaseUrl(baseUrl);
      const selectedModel = DEFAULT_MODELS.colab.includes(customModel)
        ? customModel
        : DEFAULT_MODELS.colab[0];
      const settings: AISettings = {
        provider: 'colab',
        apiKey: '',
        baseUrl: cleanUrl,
        customModel: selectedModel,
      };
      await setSetting('ai_settings', settings);
    } else {
      const actualProvider = detectProviderFromKey(apiKey) || provider;
      const settings: AISettings = {
        provider: actualProvider,
        apiKey: apiKey.trim(),
        baseUrl: baseUrl.trim() || undefined,
        // Model otomatis dipilihkan yang paling direkomendasikan & tercepat
        customModel: DEFAULT_MODELS[actualProvider][0],
      };
      await setSetting('ai_settings', settings);
    }
    setSavedSuccess(true);
    if (onSaved) onSaved();
    setTimeout(() => {
      setSavedSuccess(false);
      onClose();
    }, 1000);
  };

  if (!isOpen) return null;

  const getProviderInfo = () => {
    switch (provider) {
      case 'colab':
        return {
          name: 'Google Colab GPU',
          badge: 'CUDA Whisper Gratis (faster-whisper)',
          link: 'https://colab.research.google.com/',
          linkText: 'Buka Google Colab',
          placeholder: 'https://xxxx.trycloudflare.com',
          defaultModel: 'large-v3-turbo',
        };
      case 'deepgram':
        return {
          name: 'Deepgram Nova-2',
          badge: 'Real-Time WebSocket (Setara Zoom)',
          link: 'https://console.deepgram.com/',
          linkText: 'Dapatkan API Key Deepgram ($200 Kredit Gratis)',
          placeholder: '40-karakter hex key Deepgram...',
          defaultModel: 'nova-2',
        };
      case 'gemini':
        return {
          name: 'Google Gemini',
          badge: 'Audio & Teks (Gratis)',
          link: 'https://aistudio.google.com/app/apikey',
          linkText: 'Dapatkan API Key Gemini di Google AI Studio',
          placeholder: 'AIzaSy...',
          defaultModel: 'gemini-1.5-flash',
        };
      case 'groq':
        return {
          name: 'Groq Cloud',
          badge: 'Whisper AI Turbo (Gratis & Sangat Cepat)',
          link: 'https://console.groq.com/keys',
          linkText: 'Dapatkan API Key Groq di Groq Console',
          placeholder: 'gsk_...',
          defaultModel: 'llama-3.1-8b-instant',
        };
      case 'openai':
        return {
          name: 'OpenAI (ChatGPT)',
          badge: 'Whisper & GPT-4o',
          link: 'https://platform.openai.com/api-keys',
          linkText: 'Dapatkan API Key OpenAI di Platform OpenAI',
          placeholder: 'sk-...',
          defaultModel: 'gpt-4o-mini',
        };
    }
  };

  const providerInfo = getProviderInfo();
  const detected = provider === 'colab' ? null : detectProviderFromKey(apiKey);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-fadeIn">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-100 dark:border-slate-800 w-full max-w-xl overflow-hidden transition-colors">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70">
          <div className="flex items-center gap-2 text-slate-800 dark:text-slate-100 font-semibold text-lg">
            <Key className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <span>Pengaturan AI &amp; GPU Server</span>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg p-1 hover:bg-slate-200/50 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Form */}
        <form onSubmit={handleSave} className="p-6 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* Privacy Note */}
          <div className="flex items-start gap-3 p-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/70 dark:border-emerald-900/50 rounded-xl text-xs text-emerald-800 dark:text-emerald-300">
            <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-emerald-900 dark:text-emerald-200">
                100% Privat — API Key Lokal atau GPU Colab Pribadi
              </p>
              <p className="mt-0.5 leading-relaxed">
                Pengaturan tersimpan di IndexedDB browser Anda sendiri. Pilih <strong>Colab GPU</strong> untuk transkrip Whisper CUDA tanpa API Key berbayar.
              </p>
            </div>
          </div>

          {/* 1. Provider-Specific Configuration */}
          {provider === 'colab' ? (
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1.5 gap-2">
                  <label className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                    URL Server Google Colab
                  </label>
                  <button
                    type="button"
                    onClick={() => setBaseUrl(window.location.origin)}
                    className="inline-flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                  >
                    <Link2 className="w-3 h-3" />
                    <span>Gunakan URL Tab Ini</span>
                  </button>
                </div>
                <input
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://xxxx.trycloudflare.com atau https://perfect-turkey-broadly.ngrok-free.app"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600 transition-all font-mono"
                />
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                  Salin URL Cloudflare Tunnel (`https://*.trycloudflare.com`) atau domain Ngrok (`https://perfect-turkey-broadly.ngrok-free.app`) dari Google Colab.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-1.5">
                    Model Whisper GPU
                  </label>
                  <select
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
                  >
                    {DEFAULT_MODELS.colab.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={handleTestColab}
                  disabled={testingColab}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600 text-white rounded-xl text-xs font-semibold transition-all disabled:opacity-60"
                >
                  {testingColab ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Menguji GPU...</span>
                    </>
                  ) : (
                    <>
                      <Cpu className="w-4 h-4 text-emerald-400" />
                      <span>Tes Koneksi GPU</span>
                    </>
                  )}
                </button>
              </div>

              {colabHealth && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded-xl text-xs text-emerald-900 dark:text-emerald-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <span>
                      Terhubung: {colabHealth.gpu_name || 'CPU Fallback'} ({colabHealth.device.toUpperCase()} / {colabHealth.compute_type})
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
                    Whisper: <strong>{colabHealth.whisper_model}</strong>
                    {colabHealth.vram_total_mb ? ` • VRAM ${colabHealth.vram_total_mb} MB` : ''}
                    {' • '}
                    Ollama LLM:{' '}
                    <strong>
                      {colabHealth.ollama_available
                        ? `Aktif (${colabHealth.ollama_models.join(', ') || 'ready'})`
                        : 'Nonaktif (opsional --with-llm)'}
                    </strong>
                  </p>
                </div>
              )}

              {colabTestError && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl text-xs text-rose-800 dark:text-rose-300 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{colabTestError}</span>
                </div>
              )}
            </div>
          ) : (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                  Tempelkan API Key Anda
                </label>
                <a
                  href={providerInfo.link}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                >
                  <span>{providerInfo.linkText}</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => handleKeyChange(e.target.value)}
                placeholder="Tempel kunci API Anda di sini (gsk_... / AIzaSy... / sk-...)"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600 transition-all font-mono"
              />
              {detected && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold mt-1.5 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Penyedia otomatis terdeteksi: <strong>{providerInfo.name}</strong></span>
                </p>
              )}
              {!detected && apiKey.trim() && (
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                  Pilih penyedia manual di bawah jika format tidak dikenali.
                </p>
              )}
            </div>
          )}

          {/* 2. Provider Selection Tabs */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Penyedia AI Aktif
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {[
                { id: 'colab', label: 'Colab GPU', tag: 'CUDA Gratis' },
                { id: 'deepgram', label: 'Deepgram', tag: 'Realtime WS' },
                { id: 'groq', label: 'Groq Cloud', tag: 'Whisper Turbo' },
                { id: 'gemini', label: 'Gemini', tag: 'Gratis' },
                { id: 'openai', label: 'OpenAI', tag: 'GPT' },
              ].map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => handleProviderSelect(item.id as AIProvider)}
                  className={`flex flex-col items-center justify-center p-2.5 rounded-xl border text-xs font-semibold transition-all ${
                    provider === item.id
                      ? 'border-indigo-600 bg-indigo-50/70 dark:bg-indigo-950/60 text-indigo-900 dark:text-indigo-200 ring-2 ring-indigo-500/20 shadow-xs'
                      : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <span>{item.label}</span>
                  <span
                    className={`text-[10px] mt-0.5 px-1.5 py-0.2 rounded-full ${
                      provider === item.id
                        ? 'bg-indigo-200 dark:bg-indigo-900 text-indigo-800 dark:text-indigo-200 font-semibold'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {item.tag}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Automatic Model Optimization Note */}
          <div className="flex items-center gap-2 px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 border border-slate-200/80 dark:border-slate-700 rounded-xl text-xs text-slate-600 dark:text-slate-300">
            <span className="flex h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>
              Model aktif:{' '}
              <strong>
                {provider === 'colab'
                  ? `Colab GPU faster-whisper (${customModel}) + WebSocket Realtime`
                  : provider === 'deepgram'
                    ? 'Deepgram Nova-2 WebSocket Realtime'
                    : provider === 'groq'
                      ? 'Whisper Large v3 Turbo & LLaMA 3.3 70B'
                      : provider === 'gemini'
                        ? 'Gemini 1.5 Flash'
                        : 'GPT-4o Mini & Whisper'}
              </strong>
            </span>
          </div>

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition-colors"
            >
              Batal
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-2 px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-sm font-semibold shadow-sm shadow-indigo-200 dark:shadow-none transition-all active:scale-98"
            >
              {savedSuccess ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-300" />
                  <span>Tersimpan!</span>
                </>
              ) : (
                <>
                  <Save className="w-4 h-4" />
                  <span>Simpan Pengaturan</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
