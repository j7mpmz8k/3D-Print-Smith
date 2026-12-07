interface RedactionCandidate {
  value: string;
  caseInsensitive: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceAllCaseInsensitive(text: string, needle: string, replacement: string): string {
  if (needle.length === 0) {
    return text;
  }
  return text.replace(new RegExp(escapeRegExp(needle), 'gi'), () => replacement);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function escapeHtmlVariant(
  value: string,
  quoteEntity: string,
  apostropheEntity: string,
  slashEntity: string,
): string {
  const escapedChars: string[] = [];
  for (const char of value) {
    switch (char) {
      case '&':
        escapedChars.push('&amp;');
        break;
      case '<':
        escapedChars.push('&lt;');
        break;
      case '>':
        escapedChars.push('&gt;');
        break;
      case '"':
        escapedChars.push(quoteEntity);
        break;
      case "'":
        escapedChars.push(apostropheEntity);
        break;
      case '/':
        escapedChars.push(slashEntity);
        break;
      default:
        escapedChars.push(char);
        break;
    }
  }
  return escapedChars.join('');
}

function buildSecretVariants(apiKey: string): RedactionCandidate[] {
  const candidates: RedactionCandidate[] = [];
  const seenExact = new Set<string>();
  const seenInsensitive = new Set<string>();

  const addExact = (value: string): void => {
    if (value.length > 0 && !seenExact.has(value)) {
      seenExact.add(value);
      candidates.push({ value, caseInsensitive: false });
    }
  };

  const addInsensitive = (value: string): void => {
    if (value.length === 0 || value === apiKey) {
      return;
    }
    const key = value.toLowerCase();
    if (!seenInsensitive.has(key)) {
      seenInsensitive.add(key);
      candidates.push({ value, caseInsensitive: true });
    }
  };

  const jsonEscaped = JSON.stringify(apiKey).slice(1, -1);
  addExact(apiKey);
  addExact(jsonEscaped);
  addExact(apiKey.replace(/\//g, '\\/'));
  addExact(jsonEscaped.replace(/\//g, '\\/'));

  addInsensitive(encodeURIComponent(apiKey));
  addInsensitive(encodeRfc3986(apiKey));

  const quoteEntities = ['&quot;', '"'];
  const apostropheEntities = ['&#39;', '&#x27;', "'"];
  const slashEntities = ['/', '&#x2f;', '&#47;'];
  for (const quoteEntity of quoteEntities) {
    for (const apostropheEntity of apostropheEntities) {
      for (const slashEntity of slashEntities) {
        addInsensitive(escapeHtmlVariant(apiKey, quoteEntity, apostropheEntity, slashEntity));
      }
    }
  }

  candidates.sort((left, right) => right.value.length - left.value.length);
  return candidates;
}

export function redactSecret(text: string, apiKey: string | null): string {
  if (apiKey === null || apiKey.length === 0) {
    return text;
  }
  // Upstream bodies often carry the key in JSON-escaped, URL-encoded (upper or
  // lower hex, including RFC 3986 punctuation), or HTML-entity-escaped forms.
  let redacted = text;
  for (const candidate of buildSecretVariants(apiKey)) {
    if (candidate.caseInsensitive) {
      redacted = replaceAllCaseInsensitive(redacted, candidate.value, '[REDACTED]');
    } else {
      redacted = redacted.split(candidate.value).join('[REDACTED]');
    }
  }
  return redacted;
}
