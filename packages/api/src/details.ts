// Key details: the codes, tracking numbers and amounts found in arriving mail.

/** How a key detail was found: by known patterns in the text, or by Workers AI, which can be wrong. */
export type DetailSource = "pattern" | "model";

/** A one-time code for signing in, or for confirming an address or an action. */
export interface CodeDetail {
  /** As written in the message. */
  value: string;
  source: DetailSource;
}

/** A carrier whose tracking page `trackingUrl` links to. */
export type Carrier = "ups" | "usps" | "fedex" | "dhl" | "royal_mail";
export const CARRIERS: readonly Carrier[] = ["ups", "usps", "fedex", "dhl", "royal_mail"];

export interface TrackingDetail {
  /** As written in the message, without spaces. */
  number: string;
  /** `null` when the carrier is one flaremail does not know, or the message does not say. */
  carrier: Carrier | null;
  source: DetailSource;
}

export interface AmountDetail {
  /** As written in the message, such as `$49.64` or `1.234,49 €`. */
  text: string;
  /** The number in `text`, or `null` when it cannot be read unambiguously. */
  value: number | null;
  /** The ISO 4217 code of its currency, when known. */
  currency: string | null;
  /** `paid`: paid or charged. `due`: still owed. `refund`: being paid back. */
  kind: "paid" | "due" | "refund" | null;
  /** Amounts are only ever found by Workers AI. */
  source: "model";
}

/** Whether the reader said a message's key details were right. */
export type DetailsFeedback = "right" | "wrong";

/** What key details found in a message when it arrived. Only what was found is present. */
export interface KeyDetails {
  code?: CodeDetail;
  tracking?: TrackingDetail;
  /** The total of a receipt or order, the amount due on a bill, or a refund. */
  amount?: AmountDetail;
}

/** The carrier's own page for a tracking number. */
export function trackingUrl(carrier: Carrier, number: string): string {
  const n = encodeURIComponent(number);
  switch (carrier) {
    case "ups":
      return `https://www.ups.com/track?tracknum=${n}`;
    case "usps":
      return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
    case "fedex":
      return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
    case "dhl":
      return `https://www.dhl.com/global-en/home/tracking.html?tracking-id=${n}&submit=1`;
    case "royal_mail":
      return `https://www.royalmail.com/track-your-item#/tracking-results/${n}`;
  }
}
