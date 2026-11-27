import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Activity } from "lucide-react";
import { api, errorMessage } from "@/lib/api/client";
import { useAction, useGeminiQuota, useProviderCredentials } from "@/lib/api/hooks";
import { ApiError, type ProviderCredential } from "@/lib/api/types";
import { Btn, Dot, Empty, ErrorState, Field, inputCls, LoadingRows } from "@/components/kit";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { relTime } from "@/lib/format";
import { cn } from "@/lib/utils";

const PROVIDER_LABEL: Record<string, string> = {
  kimi: "Kimi (Moonshot AI)",
  gemini: "Gemini (Google AI)",
};

const INV = [["providers"]];

/* ── ProfileSwitch ─────────────────────────────────────────────── */
/* Exact same component as in Codex.tsx — h-7 w-[64px], "On"/"Off" */

function ProfileSwitch({ on, pending, onToggle, label }: { on: boolean; pending: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={`${on ? "Disable" : "Enable"} ${label}`}
      title={on ? `Disable ${label}` : `Enable ${label}`}
      disabled={pending}
      onClick={onToggle}
      className={cn(
        "relative flex h-7 w-[64px] shrink-0 items-center rounded-full border bg-background px-0.5 shadow-sm transition active:scale-[0.97] disabled:opacity-50",
        on && "border-foreground bg-foreground text-background",
      )}
    >
      <span className={cn("absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-foreground transition-all duration-300 ease-out", on && "left-[38px] bg-background")} />
      <span className={cn("relative z-10 w-full text-center text-[10.5px] font-medium", on ? "pr-5" : "pl-5")}>
        {pending ? "…" : on ? "On" : "Off"}
      </span>
    </button>
  );
}

/* ── ConnectKimiDialog ─────────────────────────────────────────── */

export function ConnectKimiDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [label, setLabel] = useState("Kimi account");
  const [session, setSession] = useState<{ jobId: string; verificationUrl: string; userCode: string } | null>(null);
  const [error, setError] = useState("");

  const start = useMutation({
    mutationFn: () => api<{ jobId: string; verificationUrl: string; userCode: string }>("/api/providers/oauth/kimi/connect", { method: "POST", body: { label: label.trim() || "Kimi account" } }),
    onSuccess: (s) => { setSession(s); setError(""); },
    onError: (e) => setError(errorMessage(e)),
  });

  useEffect(() => {
    if (!open) { setSession(null); setError(""); start.reset(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!session || !open) return;
    const t = setInterval(async () => {
      try {
        const s = await api<{ status: string }>(`/api/providers/oauth/jobs/${session.jobId}`);
        if (s.status === "completed") {
          qc.invalidateQueries({ queryKey: INV[0] });
          toast("Kimi account connected");
          onOpenChange(false);
        } else if (s.status === "failed" || s.status === "cancelled") {
          setError("Authorization failed or expired. Try again.");
          setSession(null);
        }
      } catch { /* keep polling */ }
    }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, open]);

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : onOpenChange(false))}>
      <DialogContent className="max-w-md rounded-2xl">
        <DialogHeader>
          <DialogTitle className="text-base">Connect Kimi account</DialogTitle>
          <DialogDescription className="text-[13px]">Uses your Kimi subscription via OAuth — same device-code flow as the Codex connect. No API key needed.</DialogDescription>
        </DialogHeader>
        {!session ? (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
            <Field label="Profile name">
              <input className={inputCls} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} autoComplete="off" required />
            </Field>
            {error && <p className="text-[12px] text-destructive">{error}</p>}
            <div className="flex justify-end gap-2 border-t pt-4">
              <Btn type="button" onClick={() => onOpenChange(false)}>Cancel</Btn>
              <Btn variant="primary" disabled={start.isPending}>{start.isPending ? "Starting…" : "Start connection"}</Btn>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl border bg-[hsl(var(--canvas))] p-4 text-[13px] leading-relaxed">
              <p>1. Open <a className="font-medium underline" href={session.verificationUrl} target="_blank" rel="noreferrer">the verification page</a> and sign in to Kimi.</p>
              <p className="mt-1">2. Confirm this code when asked:</p>
              <p className="mono mt-2 select-all rounded-lg border bg-background px-3 py-2 text-center text-[18px] font-semibold tracking-widest">{session.userCode}</p>
              <p className="mt-2 text-muted-foreground">This window detects approval automatically.</p>
            </div>
            {error && <p className="text-[12px] text-destructive">{error}</p>}
            <div className="flex items-center justify-between border-t pt-4">
              <span className="flex items-center gap-2 text-[13px] text-muted-foreground"><span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-foreground/15 border-t-foreground" />Waiting for approval…</span>
              <Btn onClick={() => onOpenChange(false)}>Cancel</Btn>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/* ── ConnectGeminiDialog ───────────────────────────────────────── */

export function ConnectGeminiDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [label, setLabel] = useState("Gemini account");
  const [step, setStep] = useState<"form" | "paste">("form");
  const [authUrl, setAuthUrl] = useState("");
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);

  const copyAuthUrl = async () => {
    const el = urlRef.current;
    el?.focus();
    el?.select();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(authUrl);
        ok = true;
      }
    } catch { /* fall through */ }
    if (!ok && el) {
      try { ok = document.execCommand("copy"); } catch { ok = false; }
    }
    setCopied(ok);
    setTimeout(() => setCopied(false), 2500);
  };

  const start = useMutation({
    mutationFn: () => api<{ authUrl: string }>("/api/providers/oauth/gemini/start", { method: "POST", body: { label: label.trim() || "Gemini account" } }),
    onSuccess: (s) => { setAuthUrl(s.authUrl); setStep("paste"); setError(""); },
    onError: (e) => setError(errorMessage(e)),
  });
  const complete = useMutation({
    mutationFn: () => api("/api/providers/oauth/gemini/complete", { method: "POST", body: { url: pasted.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: INV[0] });
      toast("Gemini account connected");
      onOpenChange(false);
    },
    onError: (e) => setError(e instanceof ApiError && e.fields?.url ? e.fields.url : errorMessage(e)),
  });

  useEffect(() => {
    if (!open) { setStep("form"); setAuthUrl(""); setPasted(""); setError(""); setCopied(false); start.reset(); complete.reset(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (step === "paste") {
      const el = urlRef.current;
      if (el) { el.focus(); el.select(); }
    }
  }, [step]);

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : onOpenChange(false))}>
      <DialogContent className="max-w-md rounded-2xl">
        <DialogHeader>
          <DialogTitle className="text-base">Connect Gemini account</DialogTitle>
          <DialogDescription className="text-[13px]">Uses your Google account via OAuth (same client as the Gemini CLI). No API key needed.</DialogDescription>
        </DialogHeader>
        {step === "form" ? (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
            <Field label="Profile name">
              <input className={inputCls} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} autoComplete="off" required />
            </Field>
            {error && <p className="text-[12px] text-destructive">{error}</p>}
            <div className="flex justify-end gap-2 border-t pt-4">
              <Btn type="button" onClick={() => onOpenChange(false)}>Cancel</Btn>
              <Btn variant="primary" disabled={start.isPending}>{start.isPending ? "Starting…" : "Get sign-in link"}</Btn>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl border bg-[hsl(var(--canvas))] p-4 text-[13px] leading-relaxed">
              <p className="font-medium">Finish on any device or browser</p>
              <p className="mt-1 text-muted-foreground">1. Copy the sign-in link below and open it wherever you want (any device, browser, or Google profile), then allow access.</p>
              <p className="mt-1 text-muted-foreground">2. You'll land on an <span className="mono">antigravity.google</span> page showing an authorization code.</p>
              <p className="mt-1 text-muted-foreground">3. Paste the code (or the full URL from the address bar) below.</p>
            </div>
            <div className="flex gap-2">
              <input ref={urlRef} readOnly value={authUrl} onFocus={(e) => e.target.select()} className={cn(inputCls, "h-9 flex-1 font-mono text-[11px]")} aria-label="Sign-in link" />
              <Btn type="button" className="h-9 shrink-0" onClick={copyAuthUrl}>{copied ? "Copied!" : "Copy link"}</Btn>
            </div>
            <p className="-mt-2 text-[11.5px] text-muted-foreground">If the button can't copy (this page is HTTP), click the field and press Ctrl+C — the text is already selected.</p>
            <textarea
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder="Paste the authorization code (or the full antigravity.google URL)"
              rows={3}
              autoComplete="off"
              spellCheck={false}
              className="w-full resize-none rounded-lg border bg-background px-3 py-2 font-mono text-[12px] outline-none focus:border-foreground/30"
            />
            {error && <p className="text-[12px] text-destructive">{error}</p>}
            <div className="flex items-center justify-between gap-2 border-t pt-4">
              <button type="button" className="text-[12.5px] underline text-muted-foreground" onClick={() => window.open(authUrl, "_blank")}>Re-open sign-in page</button>
              <div className="flex gap-2">
                <Btn type="button" onClick={() => onOpenChange(false)}>Cancel</Btn>
                <Btn type="button" variant="primary" disabled={complete.isPending || !pasted.trim()} onClick={() => complete.mutate()}>{complete.isPending ? "Connecting…" : "Finish connection"}</Btn>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/* ── GeminiQuotaDialog ─────────────────────────────────────────── */

export function GeminiQuotaDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useGeminiQuota();
  const accounts = q.data?.accounts ?? [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg rounded-2xl">
        <DialogHeader>
          <DialogTitle className="text-base">Antigravity usage</DialogTitle>
          <DialogDescription className="text-[13px]">Live subscription quota from your connected Google account(s).</DialogDescription>
        </DialogHeader>
        {q.isLoading ? <LoadingRows n={5} /> : q.isError ? <ErrorState error={q.error} retry={q.refetch} /> : !accounts.length ? (
          <Empty title="No Gemini OAuth account" hint="Connect a Google account with OAuth to see its quota." />
        ) : (
          <div className="max-h-[420px] space-y-5 overflow-y-auto pr-1">
            {accounts.map((acc) => (
              <div key={acc.credential.id}>
                <div className="flex items-baseline justify-between gap-2">
                  <p className="truncate text-[14px] font-medium">{acc.credential.label}</p>
                  <p className="shrink-0 text-[11.5px] text-muted-foreground">{acc.plan ?? ""}{acc.plan && acc.credential.account_email ? " · " : ""}{acc.credential.account_email ?? ""}</p>
                </div>
                {acc.error ? <p className="mt-2 text-[12px] text-destructive">{acc.error}</p> : (
                  <ul className="mt-3 space-y-2.5">
                    {acc.models.map((m) => {
                      const pct = m.remaining === null ? null : Math.round(m.remaining * 100);
                      return (
                        <li key={m.id}>
                          <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                            <span className="truncate">{m.display_name ?? m.id}</span>
                            <span className={cn("shrink-0 tabular-nums", pct !== null && pct < 20 ? "text-destructive" : "text-muted-foreground")}>{pct === null ? "—" : `${pct}%`}</span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-secondary">
                            {pct !== null && <div className={cn("h-full rounded-full transition-all", pct < 20 ? "bg-destructive" : "bg-foreground")} style={{ width: `${Math.max(pct, 2)}%` }} />}
                          </div>
                          {m.reset_time && <p className="mt-0.5 text-[11px] text-muted-foreground">resets {relTime(m.reset_time)}</p>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ))}
            <div className="flex items-center justify-between border-t pt-3">
              <span className="text-[11.5px] text-muted-foreground">Updated {q.data?.fetched_at ? relTime(q.data.fetched_at) : ""}</span>
              <Btn onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? "Refreshing…" : "Refresh"}</Btn>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/* ── ProviderProfiles (main section) ───────────────────────────── */

export function ProviderProfiles() {
  const q = useProviderCredentials();
  const [busyId, setBusyId] = useState<string>("");
  const [revoking, setRevoking] = useState<ProviderCredential | null>(null);
  const [connectKimi, setConnectKimi] = useState(false);
  const [connectGemini, setConnectGemini] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const toggle = useAction<{ id: string; kind: "enable" | "disable" }>((v) => `/api/providers/credentials/${v.id}/${v.kind}`, INV);
  const revoke = useAction<string>((id) => `/api/providers/credentials/${id}`, INV, { method: "DELETE" });

  const all = q.data ?? [];
  return (
    <section className="mb-12">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight">Kimi &amp; Gemini</h2>
          <p className="mt-0.5 text-[12.5px] text-muted-foreground">Routed by model prefix — connect with OAuth.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Btn onClick={() => setQuotaOpen(true)}><Activity className="h-3.5 w-3.5" />Usage</Btn>
          <Btn onClick={() => setConnectKimi(true)}>Connect Kimi</Btn>
          <Btn onClick={() => setConnectGemini(true)}>Connect Gemini</Btn>
        </div>
      </div>
      {q.isLoading ? <LoadingRows /> : q.isError ? <ErrorState error={q.error} retry={q.refetch} /> : !all.length ? (
        <Empty title="No provider profiles" hint="Connect a Kimi or Gemini account via OAuth to route matching models." action={<Btn variant="primary" onClick={() => setConnectGemini(true)}>Connect Gemini</Btn>} />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {all.map((c) => (
            <div key={c.id} className="flex flex-col rounded-xl border bg-background p-4 transition duration-200 hover:-translate-y-0.5 hover:border-foreground/30 hover:shadow-md">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{c.label}</span>
                <Dot state={c.status} />
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">
                {PROVIDER_LABEL[c.provider] ?? c.provider}
                {c.auth_type === "oauth" ? " · OAuth" : " · API key"}
                {c.account_email ? ` · ${c.account_email}` : ""}
              </p>
              <dl className="mt-3 flex-1 space-y-1 text-[12.5px]">
                {([["Last used", c.last_used_at], ["Created", c.created_at]] as [string, string | null][]).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between">
                    <dt className="text-muted-foreground">{k}</dt>
                    <dd>{v ? relTime(v) : "—"}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-4 flex items-center justify-between gap-2 border-t pt-3">
                {(c.status === "active" || c.status === "disabled") ? (
                  <ProfileSwitch
                    on={c.status === "active"}
                    pending={toggle.isPending && busyId === c.id}
                    label={c.label}
                    onToggle={() => {
                      setBusyId(c.id);
                      const kind = c.status === "active" ? "disable" : "enable";
                      toggle.mutate({ id: c.id, kind }, { onSuccess: () => toast(kind === "disable" ? `${c.label} disabled` : `${c.label} enabled`) });
                    }}
                  />
                ) : <span />}
                {c.status !== "revoked" && <Btn variant="danger" className="h-7 px-2.5 text-[12px]" onClick={() => setRevoking(c)}>Revoke</Btn>}
              </div>
            </div>
          ))}
        </div>
      )}
      <ConnectKimiDialog open={connectKimi} onOpenChange={setConnectKimi} />
      <ConnectGeminiDialog open={connectGemini} onOpenChange={setConnectGemini} />
      <GeminiQuotaDialog open={quotaOpen} onOpenChange={setQuotaOpen} />
      <Dialog open={!!revoking} onOpenChange={(o) => !o && setRevoking(null)}>
        <DialogContent className="max-w-sm rounded-2xl">
          <DialogHeader>
            <DialogTitle className="text-base">Revoke {revoking?.label}?</DialogTitle>
            <DialogDescription className="text-[13px]">"{revoking?.label}" will leave the routing pool for good. This cannot be undone, and the stored key is not shown.</DialogDescription>
          </DialogHeader>
          <div className="mt-2 flex justify-end gap-2">
            <Btn onClick={() => setRevoking(null)}>Cancel</Btn>
            <Btn variant="danger" disabled={revoke.isPending} onClick={() => revoking && revoke.mutate(revoking.id, { onSuccess: () => toast(`${revoking.label} revoked`), onSettled: () => setRevoking(null) })}>
              {revoke.isPending ? "Revoking…" : "Revoke"}
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
