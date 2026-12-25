/**
 * The small part of Markdown that the acceptance contract uses: level-2
 * sections, `- Name: value` fields, top-level bullets and one table.
 *
 * HTML comments are removed first. They hold template guidance, and a reader of
 * the rendered page cannot see them, so nothing in one may count as content.
 */

// A backtick fence cannot have a backtick after it: "```npm test```" is inline code.
const FENCE = /^ {0,3}(?:(`{3,})(?!.*`)|(~{3,}))/;
const fenceMark = (line) => line.match(FENCE)?.slice(1).find(Boolean);
const PLACEHOLDER = /^(?:tbd|tba|todo|fixme|fill (?:this )?in|pending review|\?+|\.{2,}|…|[-–—_]+)\.?$/i;

/**
 * Drop HTML comments the way GitHub hides them. One that starts a line runs to
 * its end or to the end of the text. One inside a paragraph needs its `-->` in
 * that paragraph. `<!--` inside code is text.
 */
export function cleanBody(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  let out = '';
  let fence = null;
  let i = 0;
  let paragraphEnd = -1;
  const paragraph = () => {
    if (paragraphEnd < i) {
      const blank = text.slice(i).search(/\n[ \t]*\n/);
      paragraphEnd = blank === -1 ? text.length : i + blank;
    }
    return paragraphEnd;
  };
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      const end = text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i) + 1;
      const mark = fenceMark(text.slice(i, end).trimEnd());
      if (fence || mark) {
        if (!fence) fence = mark;
        else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }
    if (text[i] === '`') {
      const run = text.slice(i).match(/^`+/)[0];
      const rest = text.slice(i + run.length, paragraph());
      const close = rest.match(new RegExp(`(?<!\`)${run}(?!\`)`));
      const length = close ? run.length * 2 + close.index : run.length;
      out += text.slice(i, i + length);
      i += length;
    } else if (text.startsWith('<!--', i)) {
      const startsLine = /(?:^|\n) {0,3}$/.test(out.slice(-4));
      const end = text.indexOf('-->', i);
      if (startsLine) i = end === -1 ? text.length : end + 3;
      else if (end !== -1 && end < paragraph()) i = end + 3;
      else { out += '<!--'; i += 4; }
    } else { out += text[i]; i += 1; }
  }
  return out;
}

/** Lines with a flag for those inside (or delimiting) a fenced code block. */
export function scanLines(text) {
  let fence = null;
  return text.split('\n').map((line) => {
    const mark = fenceMark(line);
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      return { line, code: true };
    }
    if (mark) fence = mark;
    return { line, code: Boolean(mark) };
  });
}

/** Lower-case `## Heading` to its content, up to the next heading of that level or above. The first of a name counts. */
export function sections(text) {
  const found = new Map();
  let name = null;
  let content = [];
  const close = () => {
    if (name !== null && !found.has(name)) found.set(name, content.join('\n').trim());
  };
  for (const { line, code } of scanLines(text)) {
    const heading = !code && line.match(/^ {0,3}##[ \t]+(.+?)[ \t#]*$/);
    if (heading) {
      close();
      name = heading[1].replace(/[*_`]/g, '').trim().toLowerCase();
      content = [];
    } else if (!code && /^ {0,3}#[ \t]/.test(line)) {
      close();
      name = null;
    } else content.push(line);
  }
  close();
  return found;
}

/**
 * Which of `names` have more than one heading, so that it is unclear which one
 * counts. `names` maps each section to every spelling of it. Headings of level 1
 * and underlined ones count, because a reader sees them as sections too, and so
 * does a heading that only adds to the name, such as "Test plan (updated)".
 */
export function ambiguousSections(text, names) {
  const lines = scanLines(text);
  const headings = lines.flatMap(({ line, code }, i) => {
    if (code) return [];
    const underlined = line.trim() && !lines[i + 1]?.code && /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i + 1]?.line ?? '');
    const title = line.match(/^ {0,3}##?[ \t]+(.+?)[ \t#]*$/)?.[1] ?? (underlined ? line : null);
    return title ? [title.replace(/[*_`]/g, '').trim().toLowerCase()] : [];
  });
  const spelled = (heading, name) => heading.startsWith(name) && /^\s*(?:$|[^a-z\s/])/.test(heading.slice(name.length));
  return Object.keys(names).filter((name) => headings
    .filter((heading) => names[name].some((spelling) => spelled(heading, spelling))).length > 1);
}

export const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
export const isBlank = (text) => !oneLine(text) || PLACEHOLDER.test(oneLine(text));

/** Top-level list items, bulleted or numbered, each with everything GitHub shows as part of it. */
export function bullets(text) {
  const items = [];
  let open = false;
  for (const { line, code } of scanLines(text)) {
    const item = !code && line.match(/^ ?(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/);
    if (item) {
      items.push(item[1]);
      open = true;
    } else if (items.length && (code || /^\s+\S/.test(line) || (open && line.trim() && !/^ {0,3}#/.test(line)))) {
      items[items.length - 1] += `\n${line}`;
    } else open = false;
  }
  return items.map((item) => item.trim());
}

/**
 * `Name: value` lines, bulleted or not, optionally bold. A value runs on over
 * the following lines and list items until a blank line or the next name.
 */
export function fields(text, names) {
  const wanted = new Map(names.map((name) => [name.toLowerCase(), name]));
  const values = new Map();
  let current = null;
  for (const { line, code } of scanLines(text)) {
    const match = !code && line.match(/^\s*(?:[-*+][ \t]+)?\*{0,2}([A-Za-z][A-Za-z /-]*?)\*{0,2}:\*{0,2}[ \t]*(.*)$/);
    const name = match && wanted.get(match[1].trim().toLowerCase());
    if (name) {
      current = values.has(name) ? null : name;
      if (current) values.set(name, match[2].trim());
    } else if (current && line.trim()) {
      values.set(current, `${values.get(current)} ${line.trim().replace(/^[-*+]\s+/, '')}`.trim());
    } else if (current && values.get(current)) current = null;
  }
  return values;
}

function cells(line) {
  const out = [''];
  let ticks = null;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      out[out.length - 1] += '|';
      i += 1;
    } else if (line[i] === '`') {
      const run = line.slice(i).match(/^`+/)[0];
      if (!ticks && line.indexOf(run, i + run.length) !== -1) ticks = run;
      else if (ticks === run) ticks = null;
      out[out.length - 1] += run;
      i += run.length - 1;
    } else if (line[i] === '|' && !ticks) out.push('');
    else out[out.length - 1] += line[i];
  }
  const trimmed = out.map((cell) => cell.trim());
  if (trimmed[0] === '') trimmed.shift();
  if (trimmed.at(-1) === '') trimmed.pop();
  return trimmed;
}

/** The first table, as one object per row keyed by lower-case header. */
export function table(text) {
  const lines = scanLines(text).filter(({ code }) => !code).map(({ line }) => line.trim());
  const rule = lines.findIndex((line, i) => i > 0 && line.includes('-') && line.includes('|')
    && /^[|:\- \t]+$/.test(line) && lines[i - 1].includes('|'));
  if (rule === -1) return null;
  const header = cells(lines[rule - 1]).map((cell) => cell.replace(/[*_`]/g, '').trim().toLowerCase());
  const rows = [];
  for (const line of lines.slice(rule + 1)) {
    if (!line.includes('|')) break;
    const values = cells(line);
    rows.push(Object.fromEntries(header.map((name, i) => [name, values[i] ?? ''])));
  }
  return { header, rows };
}

/** `N/A` with its reason, or null when the value is not an N/A. */
export function notApplicable(value) {
  const match = oneLine(value).match(/^(?:n\/?a|not applicable)\b[\s:;,.–—-]*(.*)$/i);
  return match ? { reason: match[1], justified: match[1].length >= 10 && !isBlank(match[1]) } : null;
}
