import { assemble } from '../upstream/context/index.js';
import type { Message } from './model.js';

export type ContextMessage = { id?: string; role: 'user' | 'assistant'; content: string };
export type TurnContext = {
  system: string;
  history: readonly ContextMessage[];
  input: { id: string; text: string };
};

export function assembleContext({ system, history, input }: TurnContext): Promise<Message[]> {
  const current = { role: 'user', id: input.id, content: input.text };
  return assemble({ system, history: [...history, current], input: undefined });
}
