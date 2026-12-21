// Slot display nicknames for non-admin users: dessert / food / animal,
// each <= 8 letters. Google account names must never reach non-admins;
// admins keep the real slot name.
export const SLOT_NICKNAMES = [
  "Mochi", "Pudding", "Brownie", "Cookie", "Cupcake", "Waffle", "Pancake",
  "Donut", "Tart", "Sorbet", "Gelato", "Fudge", "Truffle", "Macaron",
  "Eclair", "Muffin", "Bagel", "Pretzel", "Panda", "Koala", "Otter",
  "Tiger", "Zebra", "Giraffe", "Penguin", "Dolphin", "Turtle", "Rabbit",
  "Kitten", "Puppy", "Mango", "Peach", "Lemon", "Berry", "Melon", "Kiwi",
];

// Stable known mapping for the current production slots.
const KNOWN = new Map([
  ["saga16226", "Mochi"],
  ["timpan8129", "Pudding"],
]);

function hashCode(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function slotNickname(realName = "", slotKey = "") {
  const clean = String(realName || "").trim().toLowerCase().replace(/@.*$/, "");
  if (KNOWN.has(clean)) return KNOWN.get(clean);
  const seed = String(slotKey || clean || "slot");
  return SLOT_NICKNAMES[hashCode(seed) % SLOT_NICKNAMES.length];
}

// Assign unique nicknames within one presented list (probe on collision).
export function assignSlotNicknames(slots) {
  const used = new Set();
  return (Array.isArray(slots) ? slots : []).map((slot) => {
    let nick = slotNickname(slot?.name, slot?.target || slot?.slotId || slot?.name);
    if (used.has(nick)) {
      const start = SLOT_NICKNAMES.indexOf(nick);
      for (let i = 1; i <= SLOT_NICKNAMES.length; i++) {
        const cand = SLOT_NICKNAMES[(start + i) % SLOT_NICKNAMES.length];
        if (!used.has(cand)) { nick = cand; break; }
      }
    }
    used.add(nick);
    return nick;
  });
}

export function displaySlotName(slot, role = "") {
  if (String(role || "").toLowerCase() === "admin") return String(slot?.name || "");
  return slotNickname(slot?.name, slot?.target || slot?.slotId || slot?.name);
}
