/**
 * The recovery address (proof@recover.euthyna.io): Cloudflare Email Routing hands each email to
 * this Worker, which posts it as received to Euthyna's API (/v1/inbound/recovery). The API proves
 * it (ZK Email) and relays the proof to the recovery contract; neither keeps the email.
 *
 * Nothing is answered to the sender: the console shows the result. An email the API does not
 * expect is dropped, and one too large is refused.
 */
export interface Env {
  /** https://api.euthyna.io */
  API_URL: string;
  /** Shared with the API (RECOVERY_INBOUND_SECRET). */
  INBOUND_SECRET: string;
}

const MAX_BYTES = 512 * 1024;

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (message.rawSize > MAX_BYTES) {
      message.setReject("Message too large");
      return;
    }
    const raw = await new Response(message.raw).arrayBuffer();
    const response = await fetch(`${env.API_URL}/v1/inbound/recovery`, {
      method: "POST",
      headers: { "content-type": "message/rfc822", "x-euthyna-inbound": env.INBOUND_SECRET },
      body: raw,
    });
    if (!response.ok) throw new Error(`The API answered ${response.status}`);
  },
} satisfies ExportedHandler<Env>;
