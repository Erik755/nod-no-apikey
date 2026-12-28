export type Locale = 'en' | 'es';

const STORAGE_KEY = 'nod.locale';

export function getLocale(): Locale {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'es' || stored === 'en') return stored;
  } catch {}
  return 'en';
}

export function setLocale(locale: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {}
}

const dictionary: Record<string, { en: string; es: string }> = {
  'welcome.copy': {
    en: 'An assistant that takes work off your plate.',
    es: 'Un asistente que te quita trabajo de encima.',
  },
  'welcome.start': { en: 'Get started', es: 'Empezar' },
  'welcome.point1.title': {
    en: 'Uses your real apps & browser',
    es: 'Usa tus apps y tu navegador de verdad',
  },
  'welcome.point1.text': {
    en: 'Controls your desktop apps and your real browser directly, with no heavy virtual machine.',
    es: 'Controla tus apps y tu navegador reales, sin una máquina virtual pesada de por medio.',
  },
  'welcome.point2.title': { en: 'No API keys needed', es: 'Sin llaves de API' },
  'welcome.point2.text': {
    en: 'Connect your existing subscription agent (Muse, Instinct, Gemini, or Claude) over MCP or HTTP.',
    es: 'Conectas el agente que ya pagas (Muse, Instinct, Gemini o Claude) por MCP o HTTP.',
  },
  'welcome.point3.title': {
    en: 'Runs privately on your computer',
    es: 'Corre privado en tu computadora',
  },
  'welcome.point3.text': {
    en: 'Only one selected agent has control at a time from your floating HUD.',
    es: 'Solo un agente tiene el control a la vez, y lo eliges desde la ventanita flotante.',
  },
  'welcome.point4.title': { en: 'Keeps you in control', es: 'Tú sigues al mando' },
  'welcome.point4.text': {
    en: 'Nod asks for your approval before deleting or overwriting files or running risky actions.',
    es: 'Nod te pide permiso antes de borrar o sobrescribir archivos o de hacer algo riesgoso.',
  },
  'welcome.note': {
    en: 'Nod +MCP, unofficial community fork of n8n-io/nod (Apache-2.0). 100% local, zero telemetry. Connected external agents follow their own privacy policies and terms.',
    es: 'Nod +MCP, fork no oficial de n8n-io/nod (Apache-2.0). 100% local, sin telemetría. Los agentes externos que conectes siguen sus propias políticas y términos.',
  },
  'agent.title': { en: 'Connect your agent', es: 'Conecta tu agente' },
  'agent.copy': {
    en: 'Nod has no brain of its own. Your agent does the thinking; Nod hands it your computer.',
    es: 'Nod no tiene cerebro propio. El que piensa es tu agente; Nod le presta tu computadora.',
  },
  'agent.instinct.text': {
    en: 'Paste the block into your conversation with Instinct. It connects over HTTP JSON.',
    es: 'Pega el bloque en tu conversación con Instinct. Se conecta por HTTP JSON.',
  },
  'agent.muse.text': {
    en: 'Add Nod as an MCP connector (Streamable HTTP) and paste the block into Muse.',
    es: 'Agrega Nod como conector MCP (Streamable HTTP) y pega el bloque en Muse.',
  },
  'agent.custom.name': { en: 'Custom agent', es: 'Agente personalizado' },
  'agent.custom.text': {
    en: 'Any MCP client: Cursor, Claude Code, Gemini, Codex, or your own.',
    es: 'Cualquier cliente MCP: Cursor, Claude Code, Gemini, Codex o el tuyo.',
  },
  'agent.hint': {
    en: 'Copy this block and paste it into your conversation with the agent. That is the whole connection.',
    es: 'Copia este bloque y pégalo en tu conversación con el agente. Esa es toda la conexión.',
  },
  'agent.copyButton': { en: 'Copy instructions', es: 'Copiar instrucciones' },
  'agent.copied': { en: 'Copied', es: 'Copiado' },
  'agent.tokenNote': {
    en: 'Your token is not unlocked yet. You can copy it later from Settings, MCP Agent.',
    es: 'Tu token todavía no está desbloqueado. Lo puedes copiar después en Ajustes, MCP Agent.',
  },
  'agent.continue': { en: 'Continue', es: 'Continuar' },
  'agent.language': { en: 'Language', es: 'Idioma' },
  'agent.setupTitle': {
    en: 'Before you copy: the URL has to work from outside this Mac',
    es: 'Antes de copiar: la URL tiene que funcionar desde fuera de esta Mac',
  },
  'agent.step1': { en: 'Install Tailscale on this Mac:', es: 'Instala Tailscale en esta Mac:' },
  'agent.step2': {
    en: 'Turn on Funnel for port 4310. Paste this in Terminal:',
    es: 'Activa Funnel para el puerto 4310. Pega esto en Terminal:',
  },
  'agent.copyCmd': { en: 'Copy command', es: 'Copiar comando' },
  'agent.step3': {
    en: 'Paste the address Tailscale shows for this Mac:',
    es: 'Pega la direcci\u00f3n que Tailscale te muestra para esta Mac:',
  },
  'agent.saveUrl': { en: 'Save', es: 'Guardar' },
  'agent.urlOk': { en: 'Ready. Your agent will connect to', es: 'Listo. Tu agente se conectar\u00e1 a' },
  'agent.urlLocal': {
    en: 'Still local. Without a public URL your agent cannot reach Nod.',
    es: 'Sigue siendo local. Sin una URL p\u00fablica tu agente no puede llegar a Nod.',
  },

  'agent.localOnly': {
    en: 'This URL only works inside this Mac. Your agent runs somewhere else, so it cannot reach 127.0.0.1. Set up Tailscale (or a tunnel) in Settings, MCP Agent, and copy again.',
    es: 'Esta URL solo funciona dentro de esta Mac. Tu agente corre fuera, asi que no puede llegar a 127.0.0.1. Configura Tailscale (o un tunel) en Ajustes, MCP Agent, y vuelve a copiar.',
  },
};

export function t(key: string): string {
  const entry = dictionary[key];
  if (!entry) return key;
  return entry[getLocale()];
}
