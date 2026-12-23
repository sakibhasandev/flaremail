import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Mailbox } from "@flaremail/api";
import { ShieldAlert } from "./icons";
import { imagePreference, keepMailPreference, showImagesByDefault, trustedImageSenders } from "../lib/prefs";
import { forgetMail, openMailCache } from "../lib/persist";
import { DensityOptions, ThemeOptions } from "./DisplaySettings";
import { MailboxPicture } from "./MailboxPicture";
import { Button, Card, CheckboxControl, PageHeader, Section } from "./ui";

/** The mailbox's picture, for someone who has one, and display settings, kept in this browser. */
export function GeneralSettings({ mailbox }: { mailbox?: Mailbox }) {
  const [always, setAlways] = useState(showImagesByDefault);
  const [trusted, setTrusted] = useState(() => trustedImageSenders.list().length);
  const [keep, setKeep] = useState(keepMailPreference.on);
  const qc = useQueryClient();
  return (
    <>
      <PageHeader
        title="General"
        description={`${mailbox ? "Apart from the picture, these" : "These"} settings are kept in this browser. Other browsers and mail apps keep their own.`}
      />
      {mailbox && (
        <Section title="Picture" description="Shown in place of the colored initial.">
          <Card className="p-5">
            <MailboxPicture mailbox={mailbox} />
          </Card>
        </Section>
      )}
      <Section title="Theme" description="Light, dark, or a photo, gradient or color behind the inbox. Backgrounds show on wide screens.">
        <Card className="p-5">
          <ThemeOptions grouped className="grid-cols-3 sm:grid-cols-5 lg:grid-cols-6" />
        </Card>
      </Section>
      <Section title="Density" description="How much room each message gets in the list.">
        <Card className="max-w-md p-2">
          <DensityOptions />
        </Card>
      </Section>
      <Section title="Images">
        <Card>
          <label className="flex cursor-pointer items-start gap-3 p-5">
            <CheckboxControl
              className="mt-0.5"
              checked={always}
              onCheckedChange={(on) => {
                imagePreference.set(on ? "always" : "ask");
                setAlways(on);
              }}
            />
            <span>
              <span className="block text-sm font-medium">Show images automatically</span>
              <span className="mt-0.5 block max-w-xl text-sm text-muted">
                Opening a message loads the images it links to on the web. Loading them can tell the sender that you opened the
                message, and when. Turn this off to show images only when you choose.
              </span>
            </span>
          </label>
          {!always && trusted > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3 text-sm">
              <span>
                Images are always shown from {trusted} {trusted === 1 ? "sender" : "senders"} you chose.
              </span>
              <Button
                size="sm"
                onClick={() => {
                  trustedImageSenders.clear();
                  setTrusted(0);
                }}
              >
                Forget them
              </Button>
            </div>
          )}
          <p className="flex items-start gap-2 border-t border-line px-5 py-3 text-[13px] text-muted">
            <ShieldAlert className="mt-px size-4 shrink-0" aria-hidden />
            Mail in Junk, and mail that fails sender checks, never shows images until you ask, whichever you choose.
          </p>
        </Card>
      </Section>
      <Section title="Mail on this device">
        <Card>
          <label className="flex cursor-pointer items-start gap-3 p-5">
            <CheckboxControl
              className="mt-0.5"
              checked={keep}
              onCheckedChange={(on) => {
                keepMailPreference.set(on);
                setKeep(on);
                void (on ? openMailCache(qc) : forgetMail());
              }}
            />
            <span>
              <span className="block text-sm font-medium">Keep a copy of your mail in this browser</span>
              <span className="mt-0.5 block max-w-xl text-sm text-muted">
                Your folders and latest mail show at once when you come back, then catch up with the server. Signing out
                deletes the copy. Turn this off on a computer that other people use.
              </span>
            </span>
          </label>
        </Card>
      </Section>
    </>
  );
}
