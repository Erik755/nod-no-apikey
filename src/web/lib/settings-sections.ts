import {
  Bell,
  Blocks,
  Brain,
  ListChecks,
  Mic,
  Monitor,
  Settings,
  ShieldCheck,
} from '../components/icons';

export const settingsSections = [
  { id: 'general', label: 'General', path: '/settings', icon: Settings },
  { id: 'mcp', label: 'MCP Agent', path: '/settings/mcp', icon: Blocks },
  {
    id: 'computer',
    label: 'Computer use',
    path: '/settings/computer-use',
    icon: Monitor,
  },
  { id: 'skills', label: 'Skills', path: '/settings/skills', icon: ListChecks },
  { id: 'notifications', label: 'Notifications', path: '/settings/notifications', icon: Bell },
  { id: 'voice', label: 'Voice & audio', path: '/settings/voice', icon: Mic },
  { id: 'memory', label: 'Memory', path: '/settings/memory', icon: Brain },
  { id: 'privacy', label: 'Privacy & data', path: '/settings/privacy', icon: ShieldCheck },
] as const;

export function isSettingsPage(path: string) {
  return settingsSections.some((section) => section.path === path);
}
