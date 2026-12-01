export interface OutgoingMail {
  from: string; to: string; subject: string; text: string;
  messageId: string; inReplyTo?: string | null; references?: string | null;
}
export interface IncomingMail {
  providerId: string;          // stable dedupe key (Message-ID, or uidvalidity:uid)
  from: string; to: string; subject: string; text: string;
  messageId?: string | null; inReplyTo?: string | null; references?: string | null;
  headers: Record<string, string>;
  receivedAt: number;          // ms UTC (provider/internal date)
}
export type SendResult = { status: 'accepted'; receipt: string };

/** Thrown when the provider may or may not have accepted the message (e.g. timeout after DATA). Never blindly retried. */
export class UncertainSendError extends Error {}
/** Thrown when the provider definitely did not accept the message. Safe to retry. */
export class SendRejectedError extends Error {}

export interface MailTransport {
  readonly mode: 'local' | 'real';
  readonly label: string;
  send(mail: OutgoingMail): Promise<SendResult>;
  fetchInbound(): Promise<IncomingMail[]>;
  /** After an uncertain send: did the provider get this Message-ID? */
  reconcile(messageId: string): Promise<'sent' | 'not_found' | 'unknown'>;
  ack?(providerIds: string[]): Promise<void>;
  /** False while the transport cannot send or read (e.g. Gmail not connected yet). Queued mail waits; nothing fails. */
  ready?(): boolean;
  /** Re-read stored connection state (e.g. the Gmail sign-in), which another server instance may have changed. */
  refresh?(): Promise<void>;
}
