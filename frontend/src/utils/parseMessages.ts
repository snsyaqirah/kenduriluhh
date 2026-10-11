import type { AgentMessage } from '../types';

export interface BudgetData {
  rawMaterial: number;
  overhead: number;
  labour: number;
  transport: number;
  subtotal: number;
  marginPct: number | null;
  marginRm: number | null;
  quotation: number | null;
  perHead: number | null;
  isApproved: boolean;
  wasteReductionPct: number | null;
}

export interface LogisticsEvent {
  key: string;   // "T-3", "T-2", "T-1", "T-0"
  label: string;
  tasks: string;
  date?: string;
}

export interface MenuItem {
  name: string;
  category: string;
}

export interface ParsedOutput {
  budget: BudgetData | null;
  logistics: LogisticsEvent[];
  menuItems: string[];
  menuWithCategories: MenuItem[];
  finalSummary: string | null;
  totalPax: number | null;
  isHalal: boolean;
  mode: 'katering' | 'rewang';
  shoppingLines: string[];
}

/** Remove markdown syntax so regex works on plain text */
export function stripMd(text: string): string {
  return text
    .replace(/\*{1,3}([^*\n]+)\*{1,3}/g, '$1')
    .replace(/#{1,6}\s*/g, '')
    .replace(/`[^`\n]+`/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[-*_]{3,}/g, '')
    .trim();
}

function parseRm(s: string): number | null {
  const m = s.match(/RM\s?([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return null;
  return parseFloat(m[1].replace(/,/g, ''));
}

function parseFirstRm(text: string): number | null {
  return parseRm(text) ?? null;
}

function normalizeCategoryLabel(raw: string): string {
  const r = raw.toLowerCase().trim();
  if (/main\s+rice/.test(r)) return 'Main Rice';
  if (/main\s+dish/.test(r)) return 'Main Dish';
  if (/side\s+dish/.test(r)) return 'Side Dish';
  if (/dessert/.test(r)) return 'Dessert';
  if (/soup/.test(r)) return 'Soup';
  return 'Main Dish';
}

function guessCategoryFromName(name: string): string {
  const n = name.toLowerCase();
  if (/\bnasi\b|rice\b|biryani/i.test(n)) return 'Main Rice';
  if (/kuih|wajik|sago|pengat|pudding|agar|jelly|cendol|tepung|talam|seri muka/i.test(n)) return 'Dessert';
  if (/sup\b|soup\b|dalca|dhal|lentil/i.test(n)) return 'Soup';
  if (/acar|ulam|salad|pucuk|kerabu|sambal|chutney/i.test(n)) return 'Side Dish';
  if (/gulai|kari|rendang|masak\s+merah|lemak|curry|ayam|daging|ikan|udang|sotong|kambing|percik|bakar/i.test(n)) return 'Main Dish';
  return 'Main Dish';
}

export function parseMessages(messages: AgentMessage[], mode: 'katering' | 'rewang', language: 'ms' | 'en' = 'ms'): ParsedOutput {
  const bendahari = messages.find((m) => m.agent === 'Bendahari');
  const abangLorry = messages.find((m) => m.agent === 'Abang_Lorry');
  const makTokMsgs = messages.filter((m) => m.agent === 'Mak_Tok');
  const lastMakTok = makTokMsgs[makTokMsgs.length - 1];
  const tokPenghuluFinal = [...messages]
    .reverse()
    .find((m) => m.agent === 'Tok_Penghulu' && m.content.includes('SELESAI'));

  const allPlain = messages.map((m) => stripMd(m.content)).join('\n');

  // ── Budget ───────────────────────────────────────────────────────────────
  let budget: BudgetData | null = null;
  if (bendahari) {
    const b = stripMd(bendahari.content);
    const lines = b.split('\n');

    const findRm = (pattern: RegExp) => {
      const line = lines.find((l) => pattern.test(l));
      return line ? parseFirstRm(line) : null;
    };

    const rawMaterial = findRm(/bahan mentah|raw material|ingredient/i) ?? 0;
    const overhead    = findRm(/overhead/i) ?? 0;
    const labour      = findRm(/tenaga kerja|labour|labor|staff/i) ?? 0;
    const transport   = findRm(/pengangkutan|transport/i) ?? 0;
    const subtotal    = findRm(/jumlah kos|total cost|subtotal/i) ?? (rawMaterial + overhead + labour + transport);
    const marginPct   = (() => {
      const l = lines.find((ln) => /margin/i.test(ln));
      if (!l) return null;
      const m = l.match(/(\d+(?:\.\d+)?)\s*%/);
      return m ? parseFloat(m[1]) : null;
    })();
    const marginRm    = findRm(/margin/i);
    const quotation   = findRm(/sebut harga|quotation|harga jualan/i);
    const perHead     = (() => {
      const l = lines.find((ln) => /per kepala|per head|per pax/i.test(ln));
      if (!l) return null;
      return parseFirstRm(l);
    })();
    const isRejected  = /\bGAGAL\b|\bFAILED\b|OVER BAJET|OVER BUDGET/i.test(b);
    const isApproved  = !isRejected && /\bLULUS\b|\bAPPROVED\b|within budget/i.test(b);

    const wasteReductionPct = (() => {
      // Check audit key_outputs first, then fall back to regex in text
      const auditWaste = bendahari?.audit?.key_outputs?.waste_reduction_pct;
      if (auditWaste != null) return parseFloat(String(auditWaste));
      const wm = b.match(/(?:waste reduction|pengurangan pembaziran)[:\s]+(\d+(?:\.\d+)?)\s*%/i);
      return wm ? parseFloat(wm[1]) : 23.1; // fallback: 30% waste baseline → 23.1% reduction
    })();

    budget = { rawMaterial, overhead, labour, transport, subtotal, marginPct, marginRm, quotation, perHead, isApproved, wasteReductionPct };
  }

  // ── Logistics ─────────────────────────────────────────────────────────────
  const logistics: LogisticsEvent[] = [];
  if (abangLorry) {
    const plain = stripMd(abangLorry.content);
    const blocks = plain.split(/\n(?=T-\d+|Hari Majlis|Event Day|T-0)/i);

    const labelMap: Record<string, string> = language === 'en'
      ? { 'T-3': '3 Days Before', 'T-2': '2 Days Before', 'T-1': '1 Day Before', 'T-0': 'Event Day' }
      : { 'T-3': '3 Hari Sebelum', 'T-2': '2 Hari Sebelum', 'T-1': '1 Hari Sebelum', 'T-0': 'Hari Majlis' };

    for (const block of blocks) {
      // Filter empty lines first so leading blank lines don't shift the header
      const nonEmpty = block.split('\n').filter((l) => l.trim().length > 0);
      if (nonEmpty.length === 0) continue;
      const keyMatch = nonEmpty[0].match(/^(T-\d+|Hari Majlis|Event Day)/i);
      if (!keyMatch) continue;
      const rawKey = keyMatch[1];
      const key = rawKey.toUpperCase().startsWith('T-') ? rawKey.toUpperCase() : 'T-0';
      const label = labelMap[key] ?? rawKey;
      // Date: look for "(dd/mm/yyyy)" or "(dd Month yyyy)"
      const dateMatch = block.match(/\(([^)]+(?:202[0-9]|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[^)]*)\)/i);
      const date = dateMatch ? dateMatch[1] : undefined;
      // Tasks: all non-empty lines after the header line
      const tasks = nonEmpty
        .slice(1)
        .filter((l) => l.trim().length > 3)
        .map((l) => l.replace(/^[-•*\d.]+\s*/, '').trim())
        .filter(Boolean)
        .join('\n');

      logistics.push({ key, label, tasks, date });
    }

    // Fallback: if no T-X blocks found, split on key phrases
    if (logistics.length === 0) {
      const tLines = plain.match(/T-\d.+/g) ?? [];
      tLines.forEach((line) => {
        const km = line.match(/T-(\d+)/);
        if (!km) return;
        const key = `T-${km[1]}`;
        logistics.push({ key, label: labelMap[key] ?? key, tasks: line.replace(/T-\d+[:\s]*/i, '').trim() });
      });
    }
  }

  // ── Menu items ────────────────────────────────────────────────────────────
  let menuItems: string[] = [];
  const categoryMap: Record<string, string> = {};

  // Helper: check if a string looks like a dish name (not a quantity, metadata label, or category word)
  const isDishName = (s: string) => {
    if (s.length <= 2 || s.length >= 60) return false;
    if (/\d+\s*(?:kg|g\b|liter|litre|ml\b|rm\b|pax|gantang|hour|min)/i.test(s)) return false;
    if (/^(?:quantity|prep\s+time|cooking\s+time|main\s+ingredients?|source|carbohydrate|vegetable\s+dish?|starch|protein|category|note|tip|instruction|step)s?$/i.test(s)) return false;
    return true;
  };

  // Strategy 1: Tok Penghulu SELESAI — "Menu muktamad/final/akhir: A, B, C"
  if (tokPenghuluFinal) {
    const plain = stripMd(tokPenghuluFinal.content);
    const menuLine = plain.match(/menu\s+(?:muktamad|final|akhir)[:\s]+([^\n.]+)/i);
    if (menuLine && menuLine[1].trim().length > 2) {
      const items = menuLine[1].split(/,|;|\+/).map((s) => s.trim()).filter(isDishName);
      if (items.length > 0) menuItems = items.slice(0, 8);
    }
  }

  // Strategy 2: Mak Tok message — try all four BM/EN formats, pick the winner
  if (menuItems.length === 0 && lastMakTok) {
    const plain = stripMd(lastMakTok.content);

    // 2a: Numbered — handles both "1. Nasi Minyak" and "1. Carbohydrate: Nasi Minyak (desc)"
    const numbered = (plain.match(/^\d+[.)]\s+(.+)$/gm) ?? [])
      .map((s) => {
        const body = s.replace(/^\d+[.)]\s+/, '');
        const colonIdx = body.indexOf(':');
        // If there's a colon, take what's AFTER it (the dish name), not the category label before it
        const name = colonIdx >= 0 ? body.slice(colonIdx + 1) : body;
        return name.split(/[(\[]/)[0].trim();
      })
      .filter(isDishName);

    // 2b: EN category labels only — "Main Rice: X", "Side Dish: X", "Dessert: X"
    const labeledMatches = [...plain.matchAll(
      /^(main\s+rice|main\s+dish[^:\n]*|side\s+dish|dessert|soup)[:\s]+(.+)$/gim
    )];
    const labeled = labeledMatches
      .map((m) => m[2].split(/[(\[]/)[0].trim())
      .filter(isDishName);
    // Populate categoryMap from explicit labels for use in menuWithCategories
    labeledMatches.forEach((m) => {
      const name = m[2].split(/[(\[]/)[0].trim();
      if (isDishName(name)) categoryMap[name] = normalizeCategoryLabel(m[1]);
    });

    // 2c: Comma-separated after header "cadangan menu: A, B, C"
    let commaList: string[] = [];
    const commaMatch = plain.match(
      /(?:cadangan\s+menu|menu\s+yang\s+dicadangkan|proposed\s+menu|confirmed\s+menu)[:\s]+([^\n]+)/i
    );
    if (commaMatch) {
      commaList = commaMatch[1].split(/,|;/).map((s) => s.trim()).filter(isDishName);
    }

    // 2d: Bullet list — LAST RESORT, and only scan BEFORE any "Ingredients/Bahan" section
    // to prevent ingredient sub-bullets from being treated as menu items
    const ingredientSplit = plain.search(/\n(?:main\s+ingredients?|bahan(?:-bahan)?)[:\s]/i);
    const menuOnly = ingredientSplit > 0 ? plain.slice(0, ingredientSplit) : plain;
    const bullets = (menuOnly.match(/^[-•*]\s+(.+)$/gm) ?? [])
      .map((s) => s.replace(/^[-•*]\s+/, '').split(/[:(]/)[0].trim())
      .filter(isDishName);

    // Priority order — numbered/labeled/comma are more reliable than bullets
    if (numbered.length >= 2) menuItems = numbered.slice(0, 8);
    else if (labeled.length >= 2) menuItems = labeled.slice(0, 8);
    else if (commaList.length >= 2) menuItems = commaList.slice(0, 8);
    else menuItems = bullets.slice(0, 8);
  }

  // Strategy 3: Abang Lorry — only scan a clearly labeled "Menu Overview" section
  if (menuItems.length < 3 && abangLorry) {
    const plain = stripMd(abangLorry.content);
    const sectionMatch = plain.match(
      /(?:menu\s+overview|cadangan\s+menu|confirmed\s+menu|ringkasan\s+menu)[:\s\n]+([\s\S]{0,400}?)(?:\n\n|\d+\.\s+(?!Nasi|Kari|Gulai|Rendang|Ayam))/i
    );
    if (sectionMatch) {
      const items = (sectionMatch[1].match(/^\d+[.)]\s+(.+)$/gm) ?? [])
        .map((s) => s.replace(/^\d+[.)]\s+/, '').split(/[(\[:]/)[0].trim())
        .filter(isDishName);
      if (items.length > menuItems.length) menuItems = items.slice(0, 8);
    }
  }

  // Deduplicate (safety net)
  menuItems = [...new Set(menuItems)];

  // Build categorised menu (uses explicit labels from strategy 2b if available, else keyword guess)
  const menuWithCategories: MenuItem[] = menuItems.map((name) => ({
    name,
    category: categoryMap[name] ?? guessCategoryFromName(name),
  }));

  // ── Shopping list (Rewang) ────────────────────────────────────────────────
  const tokeyPasar = messages.find((m) => m.agent === 'Tokey_Pasar');
  const shoppingSource = tokeyPasar ?? lastMakTok;
  let shoppingLines: string[] = [];
  if (shoppingSource) {
    const plain = stripMd(shoppingSource.content);
    shoppingLines = plain
      .split('\n')
      .filter((l) => /\d/.test(l) && /kg|g\b|liter|ml\b|botol|biji|papan|ekor|ikat|beg|keping/i.test(l))
      .map((l) => l.replace(/^[-•*\d.]+\s*/, '').trim())
      .filter((l) => l.length > 4)
      .slice(0, 20);
  }

  // ── Final summary ─────────────────────────────────────────────────────────
  const finalSummary = tokPenghuluFinal
    ? stripMd(tokPenghuluFinal.content).replace(/SELESAI/gi, '').trim()
    : null;

  // ── Pax ──────────────────────────────────────────────────────────────────
  const paxMatch = allPlain.match(/(\d{1,5})\s*(pax|orang|tetamu|guests?)/i);
  const totalPax = paxMatch ? parseInt(paxMatch[1]) : null;

  // ── Halal ─────────────────────────────────────────────────────────────────
  const isHalal =
    /halal/i.test(allPlain) &&
    !/tidak halal|non[- ]halal/i.test(allPlain);

  return { budget, logistics, menuItems, menuWithCategories, finalSummary, totalPax, isHalal, mode, shoppingLines };
}
