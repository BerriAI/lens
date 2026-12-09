"use client";

import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Sparkles } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "../../ui/sheet";
import { StatusDot } from "../../shared/StatusDot";
import { useLensApi } from "../data/LensServices";
import type { SignalAlertView } from "../model/types";
import { useOptionalOnboarding } from "../onboarding/OnboardingContext";
import { useAlertsRoute, useLensRoute, useSettingsRoute } from "../route";
import { SettingsCard, SettingsSection } from "./SettingsSection";

export function SlackIntegration() {
  const api = useLensApi();
  const route = useSettingsRoute();
  const { setTab } = useLensRoute();
  const alerts = useAlertsRoute();
  const onboarding = useOptionalOnboarding();
  const canConfigure = !!onboarding?.canInvestigate && !onboarding.readOnly;
  const query = useQuery({
    queryKey: ["signal-alerts", api.scope],
    queryFn: () => api.signalAlerts(),
    enabled: canConfigure,
  });
  const saved = query.data;
  return (
    <SettingsSection
      heading="Slack"
      description="Choose what Lens sends to your Slack channel."
    >
      <SettingsCard className="space-y-4">
        {!canConfigure ? (
          <p className="text-sm text-muted-foreground">
            Ask your Lens administrator to connect Slack
          </p>
        ) : query.error ? (
          <div role="alert" className="space-y-2 text-sm">
            <p>Could not load your Slack connection</p>
            <Button variant="outline" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : !saved ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading Slack connection…
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="flex items-center gap-2 text-sm">
                <StatusDot state={saved.connected ? "ok" : "off"} />
                {saved.connected ? "Slack connected" : "Connect Slack"}
              </p>
              {saved.connected && api.scope !== "demo" && (
                <Button
                  variant="ghost"
                  onClick={() => route.configureSlack("connection")}
                >
                  Change connection
                </Button>
              )}
            </div>
            {saved.findings_managed_by_environment && (
              <p className="text-sm text-muted-foreground">
                Findings currently use your deployment’s Slack settings. Saving
                findings settings here replaces that setup
              </p>
            )}
            {saved.connected ? (
              <>
                {api.scope === "demo" && (
                  <p className="text-xs text-muted-foreground">
                    Sample connection. No Slack messages are sent in demo mode
                  </p>
                )}
                <div className="divide-y border-t">
                  <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div className="min-w-0 flex-1 basis-52">
                      <h3 className="text-sm font-medium">Findings</h3>
                      <p className="mt-1 text-sm text-muted-foreground">
                        Repeated issues across multiple runs, found by
                        investigations
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {saved.findings_enabled
                          ? "Notifications on"
                          : "Notifications off"}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      onClick={() => route.configureSlack("findings")}
                    >
                      <Sparkles aria-hidden className="size-4" />
                      Configure findings
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                    <div className="min-w-0 flex-1 basis-52">
                      <h3 className="text-sm font-medium">Signals</h3>
                      <p className="mt-1 text-sm text-muted-foreground">
                        Quick notifications when a run matches a flag you
                        choose, such as prompt injection
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {saved.enabled
                          ? "Notifications on"
                          : "Notifications off"}
                      </p>
                    </div>
                    <Button variant="outline" onClick={() => {
                      setTab("signals");
                      alerts.setSettings("slack");
                    }}>
                      <Bell aria-hidden className="size-4" />
                      Configure signal notifications
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  Add a Slack incoming webhook, then choose findings, alerts, or
                  both
                </p>
                <Button onClick={() => route.configureSlack("connection")}>
                  Connect Slack
                </Button>
              </>
            )}
          </>
        )}
      </SettingsCard>
      <Sheet
        open={canConfigure && !!route.slack}
        onOpenChange={(open) => {
          if (!open) route.configureSlack(null);
        }}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>
              {route.slack === "findings"
                ? "Findings on Slack"
                : "Connect Slack"}
            </SheetTitle>
            <SheetDescription>
              {route.slack === "findings"
                ? "Get notified when investigations find repeated issues across runs"
                : "Choose a channel in Slack and paste its incoming webhook here"}
            </SheetDescription>
          </SheetHeader>
          {saved && route.slack && (
            <SlackForm
              key={`${route.slack}-${saved.revision}`}
              saved={saved}
              section={route.slack}
              onDone={() => route.configureSlack(null)}
            />
          )}
        </SheetContent>
      </Sheet>
    </SettingsSection>
  );
}

function SlackForm({
  saved,
  section,
  onDone,
}: {
  saved: SignalAlertView;
  section: "connection" | "findings";
  onDone: () => void;
}) {
  const api = useLensApi();
  const client = useQueryClient();
  const id = useId();
  const [webhook, setWebhook] = useState("");
  const [enabled, setEnabled] = useState(saved.findings_enabled);
  const save = useMutation({
    mutationFn: () =>
      api.saveSignalAlerts({
        revision: saved.revision,
        enabled: saved.enabled,
        signal_ids: saved.signal_ids,
        ...(section === "findings"
          ? { findings_enabled: enabled }
          : { webhook_url: webhook.trim() }),
      }),
    onSuccess: (result) => {
      client.setQueryData(["signal-alerts", api.scope], result);
      onDone();
    },
  });
  return (
    <form
      className="space-y-5 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      {section === "connection" ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            In your Slack app, open Incoming Webhooks, add a webhook to your
            workspace, and choose the channel that should receive notifications
          </p>
          <a
            className="inline-block text-sm underline underline-offset-4"
            href="https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/"
            target="_blank"
            rel="noreferrer"
          >
            Open Slack’s setup guide
          </a>
          <div className="space-y-2">
            <label htmlFor={id} className="text-sm font-medium">
              Slack webhook URL
            </label>
            <Input
              id={id}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={webhook}
              placeholder="Paste your Slack incoming webhook URL"
              onChange={(event) => setWebhook(event.target.value)}
              required
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Your webhook is stored encrypted.{" "}
            {saved.connected
              ? "Existing notification choices stay the same"
              : "Connecting Slack does not enable notifications"}
          </p>
        </div>
      ) : (
        <>
          <label
            htmlFor={id}
            className="flex items-center justify-between gap-4 text-sm font-medium"
          >
            Send new findings to Slack
            <Switch id={id} checked={enabled} onCheckedChange={setEnabled} />
          </label>
          <p className="text-sm text-muted-foreground">
            Includes open findings from all agents and teams in this Lens
            workspace. Each message includes the issue title, agent, number of
            supporting runs, and a link to the evidence
          </p>
          <p className="text-sm text-muted-foreground">
            Only findings first discovered after you enable this are sent.
            Existing findings and captured prompts stay in Lens
          </p>
        </>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-destructive">
          {save.error.message}
        </p>
      )}
      <div className="flex justify-end gap-2 border-t pt-4">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={
            save.isPending || (section === "connection" && !webhook.trim())
          }
        >
          {save.isPending
            ? "Saving…"
            : section === "connection"
              ? "Save connection"
              : "Save findings settings"}
        </Button>
      </div>
    </form>
  );
}
