/** @file Wire-only Responses instruction layout. No cache settings, storage or session state. */
import type { OpenAIResponsesRequestBody } from './anthropicToOpenAIResponses';

const SHORT_INSTRUCTIONS = 'Follow the developer instructions.';

/**
 * Build the prefix before appending history. In passthrough mode the converter supplies
 * a single top-level system item instead of instructions. Preserve its part breakpoints.
 */
export function arrangeResponsesPrefix(body: OpenAIResponsesRequestBody): void {
    const first = body.input[0];
    const message = first && 'role' in first ? first : undefined;
    if (body.instructions === SHORT_INSTRUCTIONS && message?.role === 'developer') return;

    const parts = body.instructions === undefined && message?.role === 'system' ? message.content : undefined;
    const instructions = body.instructions ?? parts?.map(part => part.type === 'input_text' ? part.text : '').join('\n');
    if (parts) body.input = body.input.slice(1);
    if (!instructions?.trim()) return;

    body.input = [{
        role: 'developer',
        content: parts?.some(part => 'cache_control' in part) ? parts : [{ type: 'input_text', text: instructions }]
    }, ...body.input];
    body.instructions = SHORT_INSTRUCTIONS;
}
