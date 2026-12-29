// Quick commands in the bot's command menu: run the things the user gets on a schedule now.

export type QuickRun =
  | { kind: 'task'; name: string } // a scheduled agent task, run now by its exact name
  | { kind: 'harel' }; // the Harel report is a legacy endpoint task (no prompt)

export interface QuickAction {
  command: string;
  label: string; // shown in "running…" / failure replies
  description: string; // the command menu text
  run: QuickRun;
}

export const QUICK_ACTIONS: QuickAction[] = [
  { command: 'aviv', label: 'עדכוני אביב', description: '👦 עדכוני אביב (משימות מהקבוצות)', run: { kind: 'task', name: 'Aviv - Action items' } },
  { command: 'gal', label: 'עדכוני גל', description: '👧 עדכוני גל (משימות מהקבוצות)', run: { kind: 'task', name: 'Gal - action items' } },
  { command: 'galday', label: 'סיכום יום גל', description: '📝 סיכום היום של גל', run: { kind: 'task', name: 'gal-daily-summary' } },
  { command: 'reminders', label: 'תזכורות', description: '⏰ תזכורות להיום', run: { kind: 'task', name: 'Daily Reminders' } },
  { command: 'harel', label: 'דוח הראל', description: '💰 דוח חיסכון הראל', run: { kind: 'harel' } },
];

const OTHER_COMMANDS = [
  { command: 'recipes', description: '🍽 פיד המתכונים' },
  { command: 'kids', description: '🧸 מה עושים עם הילדים' },
  { command: 'collections', description: '📍 האוספים (מקומות, ציוד, רעיונות)' },
  { command: 'web', description: '🌐 משימה באתר (סוכן הדפדפן)' },
  { command: 'browser', description: '🖥 פתח את הדפדפן של הסוכן' },
  { command: 'webstop', description: '⛔ עצור את משימת הדפדפן' },
  { command: 'profile', description: '🪪 הפרטים שלי לטפסים' },
  { command: 'hunts', description: '🔎 חיפושים שבועיים (מחסן עצים, טיסות…)' },
  { command: 'summary', description: '💬 סיכום כל הקבוצות' },
  { command: 'status', description: '🩺 מצב המערכת' },
  { command: 'secmon', description: '🛡 ניטור אבטחה (מצב, השהיה)' },
  { command: 'site', description: '📊 ביקורים ב-reelbanana (7 ימים)' },
  { command: 'groups', description: '👥 קבוצות במעקב' },
];

export function quickByCommand(command: string): QuickAction | undefined {
  return QUICK_ACTIONS.find((a) => a.command === command);
}

export function botCommands(): { command: string; description: string }[] {
  return [...QUICK_ACTIONS.map(({ command, description }) => ({ command, description })), ...OTHER_COMMANDS];
}
