export type ViewId = "live" | "print" | "comp" | "setoran";

export const VIEWS: { id: ViewId; key: string; label: string }[] = [
  { id: "live", key: "1", label: "live" },
  { id: "print", key: "2", label: "print" },
  { id: "comp", key: "3", label: "computers" },
  { id: "setoran", key: "4", label: "reports" },
];

export function viewKey(name: string): ViewId | null {
  switch (name) {
    case "1":
    case "s":
      return "live";
    case "2":
    case "p":
      return "print";
    case "3":
    case "c":
      return "comp";
    case "4":
    case "d":
      return "setoran";
    default:
      return null;
  }
}

export const ROOT_HINTS: [string, string][] = [
  ["enter/l", "open"],
  ["1-4", "jump"],
  ["?", "help"],
  ["q", "quit"],
];

export const VIEW_HINTS: Record<ViewId, [string, string][]> = {
  live: [
    ["enter", "resume"],
    ["l", "log"],
    ["e", "edit"],
    ["esc", "back"],
  ],
  print: [
    ["m", "meta"],
    ["p", "preview"],
    ["k", "send"],
    ["esc", "back"],
  ],
  comp: [
    ["j/k", "select"],
    ["enter/r", "refresh"],
    ["a/e/d", "add/edit/delete"],
    ["w/m/l/x", "watcher/log/wipe"],
    ["esc", "back"],
  ],
  setoran: [
    ["r", "sync"],
    ["enter", "diff"],
    ["esc", "back"],
    ["?", "help"],
  ],
};

export const HELP: [string, string][] = [
  ["nav", "enter / l open · esc / h back · up/down or j/k move"],
  ["jump", "1/s live · 2/p print · 3/c computers · 4/d reports"],
  ["live", "l log · enter resume · e edit · a add pc · r retry · d delete · x close"],
  ["log", "j/k select event · ↑/↓ PgUp/PgDn scroll · esc/h back"],
  ["print", "m meta · p preview · k send · v 58/80 · e expense · b clear"],
  ["comp", "j/k select · enter/r refresh · a/e/d add/edit/delete · w/m watcher · l log · x wipe"],
  ["scan", "add/edit pc: tab to scan qr, enter countdown 3s, aim at the QR code - needs termux-api + zbar"],
  ["reports", "r sync · enter diff · l local · g gas · x sign out"],
  ["", ""],
  ["keys", "? help · q quit · ^c quit"],
  ["note", "designed for 40-60 cols; lines clip, never wrap"],
];
