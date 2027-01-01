/**
 * Windows PowerShell 5.1 (`Set-Content -Encoding UTF8`) and several Windows editors save UTF-8 with a
 * byte-order mark, which JSON.parse refuses (#764). Every read of a JSON file a person can own or
 * hand-edit goes through here. A file align rewrites is written without the mark; align never
 * rewrites one only to drop it, and undo puts the original bytes back.
 */
export const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
