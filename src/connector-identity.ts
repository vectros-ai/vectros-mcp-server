/**
 * The identity a hosted connector's MCP surface carries: the connector's name and its context's name. A client that shows
 * several connectors' tools side by side (they share the same tool names) needs it to tell them apart, and the model needs
 * it to know which context a tool acts on.
 */
export interface ConnectorIdentity {
  /** The connector's name, as its owner set it. */
  connectorName: string;
  /** The name of the context the connector is bound to. */
  contextName: string;
}

/** The longest connector name carried, in code points. */
export const MAX_CONNECTOR_NAME = 64;
/** The longest context name carried, in code points. */
export const MAX_CONTEXT_NAME = 100;

/**
 * Control and format characters (including bidirectional overrides and zero-width characters), line or paragraph
 * separators, variation selectors, and the filler characters that render as blank (Hangul fillers, the Braille blank,
 * the combining grapheme joiner): any of them could reshape the text a model reads around the name, or carry text a
 * person cannot see.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}\u034F\u115F\u1160\u2800\u3164\uFFA0]/gu;

/** An owner-authored name as data: unsafe characters removed, cut to `max` code points, surrounding whitespace trimmed. */
export function nameAsData(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  return Array.from(raw.replace(UNSAFE, '')).slice(0, max).join('').trim();
}

/** A name in double quotes, with any quote or backslash inside it escaped, so it can never end the quotation early. */
function quoted(name: string): string {
  return JSON.stringify(name);
}

/** The text an identity adds to the server: its title, its instructions and the suffix of every tool description. */
export interface ConnectorIdentityText {
  title: string;
  instructions: string;
  toolDescriptionSuffix: string;
}

/**
 * Build the identity text. `readOnly`: every tool the server offers only reads, so the instructions say so; otherwise
 * they say the tools read and write. Throws when either name is empty once unsafe characters are removed: the text
 * exists to tell connectors apart, and an empty name cannot.
 */
export function connectorIdentityText(identity: ConnectorIdentity, { readOnly = false }: { readOnly?: boolean } = {}): ConnectorIdentityText {
  const connector = nameAsData(identity?.connectorName, MAX_CONNECTOR_NAME);
  const context = nameAsData(identity?.contextName, MAX_CONTEXT_NAME);
  if (connector.length === 0) throw new Error('The connector identity needs a connector name with visible characters.');
  if (context.length === 0) throw new Error('The connector identity needs a context name with visible characters.');
  return {
    title: connector,
    instructions:
      `Vectros connector ${quoted(connector)} for the context ${quoted(context)}. ` +
      (readOnly
        ? 'Every tool reads data in that context only, as the signed-in user.'
        : 'Every tool reads and writes data in that context only, as the signed-in user.'),
    toolDescriptionSuffix: ` (Vectros connector ${quoted(connector)}, context ${quoted(context)})`,
  };
}
