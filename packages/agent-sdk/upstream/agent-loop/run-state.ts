// 运行终态的唯一来源。运行到达终态后不再产生事件。
// 集合是循环终止状态与持久化状态的并集：循环只产出前三态，持久化状态另有 interrupted，
// 因此终态判定对两者都必须成立。
export const terminalStates: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export function isTerminalState(state: string | null | undefined): boolean {
  return state !== null && state !== undefined && terminalStates.has(state);
}
