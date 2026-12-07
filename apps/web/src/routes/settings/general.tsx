import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { ShieldAlert } from "../../components/icons";
import { imagePreference, showImagesByDefault, trustedImageSenders } from "../../lib/prefs";
import { DensityOptions, ThemeOptions } from "../../components/DisplaySettings";
import { Button, Card, CheckboxControl, PageHeader, Section } from "../../components/ui";

export const Route = createFileRoute("/settings/general")({
  component: General,
});

function General() {
  const [always, setAlways] = useState(showImagesByDefault);
  const [trusted, setTrusted] = useState(() => trustedImageSenders.list().length);
  return (
    <>
      <PageHeader title="General" description="These settings are kept in this browser. Other browsers and mail apps keep their own." />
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
    </>
  );
}
