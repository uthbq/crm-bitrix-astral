const LEGAL_PREFIX_RE =
  /^(?:(?:Передача|Предоставление)\s+)?(?:простых\s+|простой\s+)?(?:неисключительных\s+|неисключительной\s+)?(?:имущественных\s+)?(?:прав(?:а)?|лицензии|лицензия)\s*(?:\([^)]{1,45}\)\s*)*(?:на\s+)?(?:право\s+)?(?:использования\s+)?(?:программы\s+для\s+ЭВМ\s+|ПО\s+|сервиса\s+)?/i;

const REGISTRY_SUFFIX_RE =
  /[.,;\s]*(?:Номер\s+в\s+(?:едином\s+)?реестре(?:\s+российского)?\s+ПО|Реестр(?:\s+российского)?\s+ПО|Рег\.?\s*№)\s*[№#]?\s*\d+[^,;]*$/i;

const PLACEHOLDERS = new Set(['—', '-', 'Не загружены', 'Нет товаров', 'Не назначен']);

export function splitProductList(raw: any): string[] {
  const s = String(raw ?? '').trim();
  if (!s || PLACEHOLDERS.has(s)) return s ? [s] : [];

  const parts: string[] = [];
  let buf = '';
  let parenDepth = 0;
  let quoteOpen = false;
  let angleDepth = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '«') angleDepth++;
    else if (ch === '»' && angleDepth > 0) angleDepth--;
    else if (ch === '"') quoteOpen = !quoteOpen;

    if ((ch === ',' || ch === ';') && parenDepth === 0 && angleDepth === 0 && !quoteOpen) {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const last = buf.trim();
  if (last) parts.push(last);
  return parts;
}

function cleanSingleProduct(raw: string): string {
  let s = raw.trim();
  if (!s || PLACEHOLDERS.has(s)) return s;

  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('«') && s.endsWith('»'))) {
    s = s.slice(1, -1).trim();
  }

  s = s.replace(REGISTRY_SUFFIX_RE, '').trim();

  for (let i = 0; i < 2; i++) {
    const next = s.replace(LEGAL_PREFIX_RE, '').trim();
    if (next === s) break;
    s = next;
  }

  s = s.replace(
    /^(?:[А-ЯЁA-Zа-яёa-z0-9\-«»"']+\s+){2,9}\(([А-ЯЁA-Z0-9][А-ЯЁA-Zа-яёa-z0-9\s\-./]{1,22})\)(?=\s|$|[.,;—–\-])/u,
    (full, abbr: string) => {
      const upperCount = (abbr.match(/[А-ЯЁA-Z]/g) || []).length;
      const hasDigit = /\d/.test(abbr);
      return upperCount >= 2 || (upperCount >= 1 && hasDigit) ? abbr.trim() : full;
    }
  );

  s = s.replace(/\s+по\s+тарифу\s+[«"']([^»"']+)[»"']/i, ' — $1');
  s = s.replace(/\s+по\s+тарифу\s+([^.,;]+?)(?=\s+(?:сроком\s+)?на\s+\d|$)/i, ' — $1');
  s = s.replace(/\s+сроком\s+на\s+/i, ' на ');
  s = s.replace(/\s+на\s+(\d+)\s*(год(?:а|ов)?|лет|г\.?|мес(?:яц(?:а|ев)?)?\.?)(?=\s|$|[.,;])/i, (_m, num, unit) => {
    const u = /^мес/i.test(unit) ? 'мес' : (/^г/i.test(unit) ? (num === '1' ? 'год' : 'г.') : unit.toLowerCase());
    return ` (${num} ${u})`;
  });

  s = s.replace(/\s{2,}/g, ' ').replace(/[.,;\s]+$/, '').trim();
  return s || raw.trim();
}

export function shortenProductName(raw: any): string {
  const s = String(raw ?? '').trim();
  if (!s || PLACEHOLDERS.has(s)) return s || '—';

  const colonIdx = s.indexOf(':');
  if (colonIdx > 0 && colonIdx < 45) {
    const group = s.slice(0, colonIdx).trim();
    const rest = s.slice(colonIdx + 1).trim();
    if (group && rest) {
      const cleanRest = cleanSingleProduct(rest);
      if (cleanRest.toLowerCase().startsWith(group.toLowerCase())) {
        return cleanRest;
      }
      return `${group}: ${cleanRest}`;
    }
  }
  return cleanSingleProduct(s);
}

export function shortenProductsList(raw: any): string[] {
  const s = String(raw ?? '').trim();
  if (!s || PLACEHOLDERS.has(s)) return s ? [s] : [];

  const parts = splitProductList(s);
  const seen = new Map<string, number>();
  for (const p of parts) {
    const short = shortenProductName(p);
    if (!short) continue;
    seen.set(short, (seen.get(short) || 0) + 1);
  }
  return Array.from(seen.entries()).map(([name, cnt]) => (cnt > 1 ? `${name} ×${cnt}` : name));
}