const HIDDEN = '<HIDDEN_TOKEN>';

/**
 * Hides access tokens in test output before it is shown. pytest prints the failing code, which
 * holds the real tokens by then, and it can shorten long values to "eyJhbG...c4Xk".
 */
export const maskTokens = (text: string, tokens: Record<string, string>): string => {
    const pasted = Object.entries(tokens)
        .map(([name, value]) => ({ name, value: value.trim() }))
        .filter(({ value }) => value !== '')
        // Longest first, so a token that contains another one is replaced whole.
        .sort((a, b) => b.value.length - a.value.length);

    const named = pasted.reduce((masked, { name, value }) => masked.split(value).join(`<${name}>`), text);

    return named
        // JWTs, including shortened ones.
        .replace(/eyJ[\w.-]*/g, HIDDEN)
        // Any other Bearer value, except placeholders and the page's own fake token.
        .replace(/\b(Bearer\s+)(?!<|invalid-mock-token\b)[^\s'",\\]+/gi, `$1${HIDDEN}`)
        // The end of a shortened pasted token, however short: "{'Autho...c4Xk'}".
        .replace(/\.\.\.([\w.+/=-]+)/g, (match, end) => (
            pasted.some(({ value }) => value.endsWith(end)) ? `...${HIDDEN}` : match
        ))
        // Any other long piece of a pasted token.
        .replace(/[\w-]{16,}/g, (piece) => (pasted.some(({ value }) => value.includes(piece)) ? HIDDEN : piece));
};
