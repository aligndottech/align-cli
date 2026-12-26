import type { AppAdapter } from '../types.js';
import { claudeCode } from './claude-code.js';
import { codex } from './codex.js';
import { copilotCli } from './copilot-cli.js';
import { cursor } from './cursor.js';
import { geminiCli } from './gemini-cli.js';
import { opencode } from './opencode.js';
import { pi } from './pi.js';

/** Every agent Align can sit beside. A new one is a file in this folder and a line here. */
export const APPS: readonly AppAdapter[] = [claudeCode, codex, copilotCli, cursor, geminiCli, opencode, pi];

export const appById = (id: string): AppAdapter | undefined => APPS.find((a) => a.capabilities.id === id);
