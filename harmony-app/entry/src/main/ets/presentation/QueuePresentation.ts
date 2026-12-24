import { QueuedMessage } from '../model/Types';
import { textBytes } from './ConversationView';

export class QueueUiInput {
  pageVisible: boolean = false;
  controlFresh: boolean = false;
  busy: boolean = false;
  loadingDetail: boolean = false;
  loadingOlder: boolean = false;
  showingCache: boolean = false;
  archived: boolean = false;
  canControl: boolean = false;
  hasPending: boolean = false;
  queueHasUnconfirmed: boolean = false;
  queueSource: string = '';
  status: string = 'offline';
  notice: string = '';
  errorText: string = '';
  sendNowToken: string = '';
}

export class QueuedActions {
  canEdit: boolean = false;
  canSendNow: boolean = false;
}

export function queuedActions(input: QueueUiInput, message: QueuedMessage): QueuedActions {
  const result = new QueuedActions();
  const fresh = input.pageVisible && input.controlFresh && !input.busy && !input.loadingDetail && !input.loadingOlder &&
    !input.showingCache && !input.archived && !input.notice.includes('未确认') && !input.errorText.includes('未确认');
  result.canEdit = fresh && input.queueSource === 'bridge' && message.status === 'queued' && message.revision.length > 0;
  result.canSendNow = result.canEdit && input.canControl && !input.hasPending && !input.queueHasUnconfirmed &&
    input.sendNowToken.length > 0 && (input.status === 'running' || input.status === 'idle');
  return result;
}

// The queue remains authoritative while an editor is open. A changed or
// dispatched entry never becomes a new message merely because text was edited.
export function queueEditMatches(messages: QueuedMessage[], id: string, revision: string): boolean {
  return revision.length > 0 && messages.some((message: QueuedMessage) =>
    message.id === id && message.status === 'queued' && message.revision === revision);
}

export function queueEditTextValid(text: string): boolean {
  return text.trim().length > 0 && textBytes(text) <= 65536;
}

export function queuePreview(messages: QueuedMessage[]): QueuedMessage[] { return messages.slice(0, 2); }
