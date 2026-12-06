// Chat Completions 协议内的提供方差异。转换实现按档案执行，不按提供方分支。
export type ChatProfile = {
  providerName: string;
  requireApiKey: boolean;
  replayReasoning: boolean;
  // 思考参数格式：DeepSeek 用 thinking 开关加 reasoning_effort，OpenAI 标准只认 reasoning_effort。
  thinking: 'thinking' | 'reasoning_effort' | 'none';
};

export const deepseekProfile: ChatProfile = { providerName: 'DeepSeek', requireApiKey: true, replayReasoning: true, thinking: 'thinking' };
export const openAICompatibleProfile: ChatProfile = { providerName: 'OpenAI 兼容', requireApiKey: false, replayReasoning: false, thinking: 'none' };
