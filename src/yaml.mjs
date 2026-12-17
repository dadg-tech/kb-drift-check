/**
 * Small dependency-free YAML reader for frontmatter and registry.yaml.
 * Supports nested maps, block sequences, inline arrays/objects, scalars,
 * quoted strings, comments, and literal/folded block scalars.
 */

function stripTrailingComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

function findMappingColon(str) {
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === ':' && bracketDepth === 0 && braceDepth === 0) {
        const next = str[i + 1];
        if (next === undefined || next === ' ' || next === '\t') return i;
      }
    }
  }
  return -1;
}

function unquoteKey(rawKey) {
  const key = rawKey.trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return parseScalar(key);
  }
  return key;
}

function splitTopLevel(str, separator = ',') {
  const parts = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble) {
      current += ch + (str[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      if (ch === separator && bracketDepth === 0 && braceDepth === 0) {
        parts.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    } else {
      current += ch;
    }
  }

  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

export function parseScalar(raw) {
  const value = raw.trim();
  if (value === '') return '';
  if (value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;

  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }

  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }

  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((item) => parseScalar(item));
  }

  if (value.startsWith('{') && value.endsWith('}')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const idx = findMappingColon(pair);
      if (idx !== -1) {
        obj[unquoteKey(pair.slice(0, idx))] = parseScalar(pair.slice(idx + 1).trim());
      }
    }
    return obj;
  }

  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number) || value.includes('.')) return number;
  }

  return value;
}

function preprocessLines(text) {
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  return rawLines.map((raw, index) => {
    const match = raw.match(/^(\s*)(.*)$/);
    const indent = match[1].replace(/\t/g, '  ').length;
    const content = stripTrailingComment(match[2]);
    return {
      lineNo: index + 1,
      raw,
      indent,
      content,
      isBlank: content.trim() === '',
    };
  });
}

function nextNonBlank(lines, index) {
  let i = index;
  while (i < lines.length && lines[i].isBlank) i++;
  return i;
}

function parseBlockScalar(lines, startIndex, parentIndent, style) {
  const folded = style.startsWith('>');
  const strip = style.endsWith('-');
  const collected = [];
  let blockIndent = null;
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (line.raw.trim() === '') {
      collected.push('');
      i++;
      continue;
    }
    if (line.indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = line.indent;
    collected.push(line.raw.slice(Math.min(blockIndent, line.raw.length)));
    i++;
  }

  let result = folded ? collected.join('\n').replace(/([^\n])\n([^\n])/g, '$1 $2') : collected.join('\n');
  if (strip) result = result.replace(/\n+$/, '');
  return { value: result, nextIdx: i };
}

function parseNode(lines, startIndex, minIndent) {
  const index = nextNonBlank(lines, startIndex);
  if (index >= lines.length || lines[index].indent < minIndent) {
    return { value: null, nextIdx: index };
  }
  const line = lines[index];
  if (line.content === '-' || line.content.startsWith('- ')) {
    return parseSequence(lines, index, line.indent);
  }
  if (findMappingColon(line.content) !== -1) {
    return parseMapping(lines, index, line.indent);
  }
  return { value: parseScalar(line.content), nextIdx: index + 1 };
}

function parseSequence(lines, startIndex, seqIndent) {
  const result = [];
  let i = startIndex;

  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent !== seqIndent) break;
    if (!(line.content === '-' || line.content.startsWith('- '))) break;

    const rest = line.content === '-' ? '' : line.content.slice(2).trimStart();
    const itemContentIndent = seqIndent + 2;

    if (rest === '') {
      const nextIndex = nextNonBlank(lines, i + 1);
      if (nextIndex < lines.length && lines[nextIndex].indent > seqIndent) {
        const parsed = parseNode(lines, nextIndex, lines[nextIndex].indent);
        result.push(parsed.value);
        i = parsed.nextIdx;
      } else {
        result.push(null);
        i++;
      }
      continue;
    }

    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const parsed = parseBlockScalar(lines, i + 1, seqIndent, rest);
      result.push(parsed.value);
      i = parsed.nextIdx;
      continue;
    }

    const colonIndex = findMappingColon(rest);
    if (colonIndex !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
      const obj = {};
      const key = unquoteKey(rest.slice(0, colonIndex));
      const valStr = rest.slice(colonIndex + 1).trim();

      if (valStr === '') {
        const nextIndex = nextNonBlank(lines, i + 1);
        if (nextIndex < lines.length && lines[nextIndex].indent > itemContentIndent) {
          const sub = parseNode(lines, nextIndex, lines[nextIndex].indent);
          obj[key] = sub.value;
          i = sub.nextIdx;
        } else {
          obj[key] = null;
          i++;
        }
      } else if (valStr === '|' || valStr === '|-' || valStr === '>' || valStr === '>-') {
        const sub = parseBlockScalar(lines, i + 1, itemContentIndent, valStr);
        obj[key] = sub.value;
        i = sub.nextIdx;
      } else {
        obj[key] = parseScalar(valStr);
        i++;
      }

      while (i < lines.length) {
        const nextIndex = nextNonBlank(lines, i);
        if (nextIndex >= lines.length) {
          i = nextIndex;
          break;
        }
        const subLine = lines[nextIndex];
        if (subLine.indent < itemContentIndent) {
          i = nextIndex;
          break;
        }
        if (subLine.indent === seqIndent && (subLine.content === '-' || subLine.content.startsWith('- '))) {
          i = nextIndex;
          break;
        }
        const subMap = parseMapping(lines, nextIndex, subLine.indent);
        Object.assign(obj, subMap.value);
        i = subMap.nextIdx;
        break;
      }

      result.push(obj);
      continue;
    }

    result.push(parseScalar(rest));
    i++;
  }

  return { value: result, nextIdx: i };
}

function parseMapping(lines, startIndex, mapIndent) {
  const obj = {};
  let i = startIndex;

  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent !== mapIndent) break;
    if (line.content === '-' || line.content.startsWith('- ')) break;

    const colonIndex = findMappingColon(line.content);
    if (colonIndex === -1) {
      i++;
      continue;
    }

    const key = unquoteKey(line.content.slice(0, colonIndex));
    const valStr = line.content.slice(colonIndex + 1).trim();

    if (valStr === '|' || valStr === '|-' || valStr === '>' || valStr === '>-') {
      const parsed = parseBlockScalar(lines, i + 1, mapIndent, valStr);
      obj[key] = parsed.value;
      i = parsed.nextIdx;
    } else if (valStr === '') {
      const nextIndex = nextNonBlank(lines, i + 1);
      if (nextIndex < lines.length) {
        const nextLine = lines[nextIndex];
        const isSequenceAtSameIndent = nextLine.indent === mapIndent && (nextLine.content === '-' || nextLine.content.startsWith('- '));
        if (nextLine.indent > mapIndent || isSequenceAtSameIndent) {
          const parsed = parseNode(lines, nextIndex, nextLine.indent);
          obj[key] = parsed.value;
          i = parsed.nextIdx;
        } else {
          obj[key] = null;
          i++;
        }
      } else {
        obj[key] = null;
        i++;
      }
    } else {
      obj[key] = parseScalar(valStr);
      i++;
    }
  }

  return { value: obj, nextIdx: i };
}

export function parseYaml(text) {
  if (!text || typeof text !== 'string') return {};
  const lines = preprocessLines(text);
  const first = nextNonBlank(lines, 0);
  if (first >= lines.length) return {};
  const { value } = parseNode(lines, first, lines[first].indent);
  return value ?? {};
}

export function parseFrontmatter(markdown) {
  const normalized = String(markdown ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }
  return {
    data: parseYaml(match[1]) || {},
    body: normalized.slice(match[0].length),
    hasFrontmatter: true,
  };
}
