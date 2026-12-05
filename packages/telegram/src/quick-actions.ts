// Quick actions: one-tap buttons (a persistent reply keyboard) and matching slash commands
// for the things the user gets on a schedule, plus the live browser.

export type QuickRun =
  | { kind: 'task'; name: string } // a scheduled agent task, run now by its exact name
  | { kind: 'harel' } // the Harel report is a legacy endpoint task (no prompt)
  | { kind: 'browser' };

export interface QuickAction {
  command: string;
  label: string; // the keyboard button text
  description: string; // the command menu text
  run: QuickRun;
}

export const QUICK_ACTIONS: QuickAction[] = [
  { command: 'aviv', label: 'אביב', description: 'עדכוני אביב (משימות מהקבוצות)', run: { kind: 'task', name: 'Aviv - Action items' } },
  { command: 'gal', label: 'גל', description: 'עדכוני גל (משימות מהקבוצות)', run: { kind: 'task', name: 'Gal - action items' } },
  { command: 'galday', label: 'סיכום יום גל', description: 'סיכום היום של גל', run: { kind: 'task', name: 'gal-daily-summary' } },
  { command: 'reminders', label: 'תזכורות', description: 'תזכורות להיום', run: { kind: 'task', name: 'Daily Reminders' } },
  { command: 'harel', label: 'חיסכון הראל', description: 'דוח חיסכון הראל', run: { kind: 'harel' } },
  { command: 'browser', label: 'דפדפן', description: 'פתח את הדפדפן של הסוכן', run: { kind: 'browser' } },
];

const OTHER_COMMANDS = [
  { command: 'web', description: 'משימה באתר (סוכן הדפדפן)' },
  { command: 'webstop', description: 'עצור את משימת הדפדפן' },
  { command: 'recipes', description: 'פיד המתכונים' },
  { command: 'summary', description: 'סיכום כל הקבוצות' },
  { command: 'status', description: 'מצב המערכת' },
  { command: 'groups', description: 'קבוצות במעקב' },
  { command: 'menu', description: 'הצג את הכפתורים המהירים' },
];

export function quickByCommand(command: string): QuickAction | undefined {
  return QUICK_ACTIONS.find((a) => a.command === command);
}

export function quickByText(text: string): QuickAction | undefined {
  const t = text.trim();
  return QUICK_ACTIONS.find((a) => a.label === t);
}

export function quickKeyboardRows(): string[][] {
  const rows: string[][] = [];
  for (let i = 0; i < QUICK_ACTIONS.length; i += 3) rows.push(QUICK_ACTIONS.slice(i, i + 3).map((a) => a.label));
  return rows;
}

export function botCommands(): { command: string; description: string }[] {
  return [...QUICK_ACTIONS.map(({ command, description }) => ({ command, description })), ...OTHER_COMMANDS];
}
