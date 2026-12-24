'use strict';
const { createHash } = require('node:crypto');
const ASYNC_METHOD = 'item/tool/requestUserInputAsync'; // Bridge projection, not an IPC method.
const OPEN = '<send_user_message_question_reply>';
const CLOSE = '</send_user_message_question_reply>';
function orderedTurns(state) {
  const history = state?.turnHistory?.kind === 'canonical' ? state.turnHistory.history : null;
  const ordered = history?.islands?.flatMap(island => (island.entries || []).map(entry => history.entitiesByKey?.[entry.value]).filter(Boolean));
  return ordered?.length ? ordered : history && Object.keys(history.entitiesByKey || {}).length ? Object.values(history.entitiesByKey) : state?.turns || [];
}
function questionId(itemId, index) { return JSON.stringify(['request_user_input_async', itemId, index]); }
function readReplies(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  if (!value.startsWith(OPEN) || !value.endsWith(CLOSE)) return null;
  try {
    const parsed = JSON.parse(value.slice(OPEN.length, -CLOSE.length));
    const replies = Array.isArray(parsed) ? parsed : [parsed];
    return replies.length && replies.every(r => r && typeof r.questionItemId === 'string' && typeof r.question === 'string' && typeof r.answer === 'string') ? replies : null;
  } catch { return null; }
}
function itemReplies(item) {
  if (item.type === 'steeringUserMessage' && item.status !== 'accepted') return [];
  const content = item.type === 'userMessage' ? item.content : item.type === 'steeringUserMessage' ? item.input : null;
  return Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? readReplies(content[0].text) || [] : [];
}
function validQuestions(questions) {
  return Array.isArray(questions) && questions.length > 0 && questions.length <= 20 && questions.every(q =>
    q && q.isSecret !== true && typeof q.title === 'string' && q.title.trim() && q.title.length <= 20000 &&
    (q.options == null || Array.isArray(q.options) && q.options.length <= 100 && q.options.every(o => typeof o === 'string' && o.trim() && o.length <= 20000)));
}
function asyncRequests(state) {
  if (state?.threadRuntimeStatus?.type !== 'active') return [];
  const turn = orderedTurns(state).findLast(t => t?.status === 'inProgress');
  if (typeof turn?.turnId !== 'string') return [];
  const answered = new Set((turn.items || []).flatMap(itemReplies).map(r => r.questionItemId));
  return (turn.items || []).flatMap(item => {
    if (item.type !== 'agentMessage' || typeof item.id !== 'string' || item.id.length > 160 || !validQuestions(item.questions)) return [];
    const questions = item.questions.map((q, i) => ({ id: questionId(item.id, i), header: `问题 ${i + 1}`, question: q.title,
      isOther: true, options: (q.options || []).map(label => ({ label, description: '' })) })).filter(q => !answered.has(q.id));
    if (!questions.length) return [];
    return [{ id: 'async:' + createHash('sha256').update(JSON.stringify([turn.turnId,item.id])).digest('hex'),
      // Keep the existing question-card wire shape for installed 0.5.1 clients.
      method: 'item/tool/requestUserInput', answerTransport: 'async-message', kind: 'questions', summary: 'Codex 需要你的回答，任务仍可继续运行。',
      canAccept: false, canDecline: false, turnId: turn.turnId, questions }];
  });
}
function replyText(replies) { return `${OPEN}\n${JSON.stringify(replies)}\n${CLOSE}`; }
function displayText(text, questions) {
  if (validQuestions(questions)) return questions.map(q => q.title + (q.options?.length ? '\n' + q.options.map(o => '• ' + o).join('\n') : '')).join('\n\n');
  const replies = readReplies(text);
  return replies ? replies.map(r => r.question + '\n回答：' + r.answer).join('\n\n') : text;
}
module.exports = { ASYNC_METHOD, orderedTurns, asyncRequests, questionId, readReplies, replyText, displayText, validQuestions };
