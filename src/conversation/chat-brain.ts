import { hasWords } from '../text.ts';
import type { SessionLanguage } from './language.ts';
import { PERSONAS } from './persona.ts';
import type { Answer, Brain, ChatMessage, ChatModel } from './ports.ts';

/** A brain that answers with a chat model, in Beni's persona and the session's language. */
export function makeChatBrain(model: ChatModel, language: SessionLanguage): Brain {
  const persona: ChatMessage = { role: 'system', content: PERSONAS[language] };
  return {
    answer: async (question, history): Promise<Answer> => {
      const reply = await model.complete(
        [
          persona,
          ...history.flatMap(({ question: asked, answer }): ChatMessage[] => [
            { role: 'user', content: asked },
            { role: 'assistant', content: answer, toolCalls: [] },
          ]),
          { role: 'user', content: question },
        ],
        [],
      );
      if (!reply.ok) {
        return reply;
      }
      const text = reply.text.trim();
      return hasWords(text)
        ? { ok: true, text }
        : { ok: false, error: 'the model answered without words' };
    },
  };
}
