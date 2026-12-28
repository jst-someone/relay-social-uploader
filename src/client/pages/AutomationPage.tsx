import { useCallback, useEffect, useState } from "react";
import { Pause, Pencil, Play, Plus, Trash2, Zap, Folder, Sparkles } from "lucide-react";
import type {
  AutomationRuleDTO,
  FolderDTO,
  ScheduleSlotDTO,
  SocialAccountDTO,
  TemplateDTO
} from "../../shared/types";
import { formatAccountDisplay } from "../../shared/validation";
import { api } from "../api";
import { AccountBadge, PlatformIcon } from "../components/Icons";
import { useToast } from "../components/Toast";

export function AutomationPage({ accounts }: { accounts: SocialAccountDTO[] }) {
  const { notify } = useToast();
  const [globalPaused, setGlobalPaused] = useState(false);
  const [rules, setRules] = useState<AutomationRuleDTO[]>([]);
  const [folders, setFolders] = useState<FolderDTO[]>([]);
  const [templates, setTemplates] = useState<TemplateDTO[]>([]);
  const [slots, setSlots] = useState<ScheduleSlotDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  // Create/edit form
  const [name, setName] = useState("");
  const [folderId, setFolderId] = useState("");
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [slotIds, setSlotIds] = useState<string[]>([]);
  const [useAi, setUseAi] = useState(false);
  const [allowUnreviewedAi, setAllowUnreviewedAi] = useState(false);
  const [defaultAiGenerated, setDefaultAiGenerated] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [aRes, fRes, tRes, sRes] = await Promise.all([
        api.listAutomation(),
        api.listFolders(),
        api.listTemplates(),
        api.listSlots()
      ]);
      setGlobalPaused(aRes.globalPaused);
      setRules(aRes.rules);
      setFolders(fRes.folders);
      setTemplates(tRes.templates);
      setSlots(sRes.slots);
      if (!folderId && fRes.folders[0]) setFolderId(fRes.folders[0].id);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to load automation rules.", "error");
    } finally {
      setLoading(false);
    }
  }, [notify, folderId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggleGlobal = async () => {
    const res = await api.setAutomationGlobalPause(!globalPaused);
    setGlobalPaused(res.globalPaused);
    notify(res.globalPaused ? "All automation paused globally." : "Automation resumed globally.", "info");
  };

  const startEdit = (r: AutomationRuleDTO) => {
    setEditingId(r.id);
    setName(r.name);
    setFolderId(r.folderId);
    setAccountIds(r.accountIds);
    setTemplateId(r.templateId ?? "");
    setSlotIds(r.slotIds);
    setUseAi(r.useAi);
    setAllowUnreviewedAi(r.allowUnreviewedAi);
    setDefaultAiGenerated(r.defaultAiGenerated);
    setShowCreate(true);
  };

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setFolderId(folders[0]?.id ?? "");
    setAccountIds([]);
    setTemplateId("");
    setSlotIds([]);
    setUseAi(false);
    setAllowUnreviewedAi(false);
    setDefaultAiGenerated(false);
    setShowCreate(false);
  };

  const handleCreate = async () => {
    if (!name.trim() || !folderId || accountIds.length === 0) {
      notify("Enter a name, choose a library folder, and select at least one account.", "error");
      return;
    }
    try {
      const payload = {
        name: name.trim(),
        folderId,
        accountIds,
        templateId: templateId || null,
        useAi,
        allowUnreviewedAi,
        defaultAiGenerated,
        slotIds
      };
      if (editingId) {
        await api.updateAutomationRule(editingId, payload);
        notify("Automation rule updated.", "success");
      } else {
        await api.createAutomationRule(payload);
        notify("Automation rule created.", "success");
      }
      resetForm();
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save rule.", "error");
    }
  };

  const handleRunNow = async () => {
    try {
      const res = await api.runAutomationNow();
      notify(`Automation scan complete — queued ${res.queued} post(s).`, "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to run automation.", "error");
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Automation</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Automatically pick unpublished videos from a <strong>library folder</strong>, apply a template or AI draft,
            and schedule them into recurring slots. Duplicate hashes are skipped automatically.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleToggleGlobal}
            className={`studio-btn-secondary text-xs ${globalPaused ? "border-amber-500/40 text-amber-400" : ""}`}
          >
            {globalPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {globalPaused ? "Resume all" : "Pause all"}
          </button>
          <button type="button" onClick={handleRunNow} className="studio-btn-secondary text-xs">
            <Zap className="h-3.5 w-3.5" />
            Run now
          </button>
          <button
            type="button"
            onClick={() => {
              if (editingId && !confirm("Discard unsaved changes to the rule you are editing?")) {
                return;
              }
              if (showCreate && !editingId) {
                resetForm();
              } else {
                resetForm();
                setShowCreate(true);
              }
            }}
            className="studio-btn-primary text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            New rule
          </button>
        </div>
      </div>

      {globalPaused && (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-xs text-amber-300">
          Global automation pause is active. No rules will queue new videos until you resume.
        </div>
      )}

      {showCreate && (
        <div className="studio-card p-5 space-y-4">
          <h2 className="text-sm font-semibold text-ink">
            {editingId ? "Edit automation rule" : "Create folder automation rule"}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="studio-label">Rule name</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Daily Reels queue"
                className="studio-input"
              />
            </div>
            <div className="space-y-1">
              <label className="studio-label">Source library folder</label>
              <select
                value={folderId}
                onChange={(e) => setFolderId(e.target.value)}
                className="studio-input"
              >
                <option value="">Select folder...</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name} ({f.videoCount})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="studio-label">Caption template (optional)</label>
              <select
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
                className="studio-input"
              >
                <option value="">None (use video caption)</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="studio-label">Time slots (optional — defaults to all active)</label>
              <div className="flex flex-wrap gap-1.5">
                {slots.map((s) => {
                  const active = slotIds.includes(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() =>
                        setSlotIds((prev) =>
                          active ? prev.filter((id) => id !== s.id) : [...prev, s.id]
                        )
                      }
                      className={`rounded-md border px-2 py-1 text-[11px] font-mono ${
                        active ? "border-accent bg-accent text-accent-ink" : "border-border bg-surface-elevated text-ink-secondary"
                      }`}
                    >
                      {s.timeOfDay}
                    </button>
                  );
                })}
                {slots.length === 0 && <span className="text-xs text-ink-muted">No slots yet</span>}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="studio-label">Target connected accounts</label>
            <div className="flex flex-wrap gap-2">
              {accounts.map((acc) => {
                const active = accountIds.includes(acc.id);
                const metaExpired =
                  (acc.platform === "facebook" || acc.platform === "instagram") &&
                  acc.expiresAt !== null &&
                  Date.parse(acc.expiresAt) <= Date.now();
                const refreshExpired =
                  acc.refreshExpiresAt !== null && Date.parse(acc.refreshExpiresAt) <= Date.now();
                const unavailable = acc.status !== "connected" || metaExpired || refreshExpired;
                const disp = formatAccountDisplay(acc);
                return (
                  <button
                    key={acc.id}
                    type="button"
                    disabled={unavailable && !active}
                    title={
                      unavailable
                        ? active
                          ? "Click to remove this unavailable account from the rule"
                          : "Reconnect this account in Connections before automating it"
                        : disp.secondary
                        ? `${disp.primary} (${disp.secondary})`
                        : disp.primary
                    }
                    onClick={() =>
                      setAccountIds((prev) =>
                        active ? prev.filter((id) => id !== acc.id) : [...prev, acc.id]
                      )
                    }
                    className={`inline-flex max-w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                      unavailable
                        ? active
                          ? "border-amber-500/60 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
                          : "border-amber-500/30 bg-amber-500/5 text-amber-400/80 opacity-70 cursor-not-allowed"
                        : active
                        ? "border-accent bg-accent text-accent-ink"
                        : "border-border bg-surface-elevated text-ink-secondary hover:border-border-strong"
                    }`}
                  >
                    <PlatformIcon platform={acc.platform} className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{disp.primary}</span>
                    {disp.secondary && (
                      <span className={`truncate text-[10px] font-normal ${active && !unavailable ? "opacity-75" : "text-ink-muted"}`}>
                        ({disp.secondary})
                      </span>
                    )}
                    {unavailable && (
                      <span className="text-[10px] shrink-0">
                        {active ? "(Remove — Reconnect in Connections)" : "(Reconnect in Connections to automate)"}
                      </span>
                    )}
                  </button>
                );
              })}
              {accountIds
                .filter((id) => !accounts.some((a) => a.id === id))
                .map((orphanId) => (
                  <button
                    key={orphanId}
                    type="button"
                    title="This account was deleted — click to remove it from the rule"
                    onClick={() => setAccountIds((prev) => prev.filter((id) => id !== orphanId))}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                  >
                    Deleted account ({orphanId.slice(0, 6)}…) · Remove
                  </button>
                ))}
              {accounts.length === 0 && accountIds.length === 0 && (
                <p className="text-xs text-ink-muted">Connect an account first.</p>
              )}
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-3 text-xs text-ink-secondary pt-1">
            <label className="flex items-start gap-2 rounded-lg border border-border bg-surface-elevated p-2.5 cursor-pointer">
              <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} className="mt-0.5 accent-accent" />
              <span>Generate caption with AI assistant</span>
            </label>
            <label className="flex items-start gap-2 rounded-lg border border-border bg-surface-elevated p-2.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={!useAi}
                checked={allowUnreviewedAi}
                onChange={(e) => setAllowUnreviewedAi(e.target.checked)}
                className="mt-0.5 accent-accent"
              />
              <span>Publish AI text unreviewed</span>
            </label>
            <label className="flex items-start gap-2 rounded-lg border border-border bg-surface-elevated p-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={defaultAiGenerated}
                onChange={(e) => setDefaultAiGenerated(e.target.checked)}
                className="mt-0.5 accent-accent"
              />
              <span className="inline-flex items-center gap-1">
                <Sparkles className="h-3 w-3" />
                Videos are AI-generated
              </span>
            </label>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={resetForm} className="studio-btn-secondary text-xs">
              Cancel
            </button>
            <button type="button" onClick={handleCreate} className="studio-btn-primary text-xs">
              {editingId ? "Update rule" : "Save rule"}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="studio-card p-12 text-center text-sm text-ink-muted">Loading rules...</div>
      ) : rules.length === 0 ? (
        <div className="studio-card p-12 text-center space-y-2">
          <Zap className="mx-auto h-8 w-8 text-ink-muted" />
          <p className="text-sm font-medium text-ink">No automation rules yet</p>
          <p className="text-xs text-ink-muted">Create a folder in Media Library, add recurring slots, then link them here.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {rules.map((r) => (
            <div key={r.id} className="studio-card p-4 flex flex-wrap items-center justify-between gap-4 min-w-0">
              <div className="space-y-1.5 min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-semibold text-ink">{r.name}</h3>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      r.paused || globalPaused
                        ? "border-amber-500/25 bg-amber-500/10 text-amber-400"
                        : "border-emerald-500/25 bg-emerald-500/10 text-emerald-500"
                    }`}
                  >
                    {globalPaused ? "Global pause" : r.paused ? "Paused" : "Active"}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {r.accountIds.map((aid) => {
                    const acc = accounts.find((a) => a.id === aid);
                    if (!acc) {
                      return (
                        <span
                          key={aid}
                          className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-300"
                        >
                          Deleted ({aid.slice(0, 6)}…)
                        </span>
                      );
                    }
                    return (
                      <span
                        key={aid}
                        className="inline-flex max-w-full items-center rounded-full border border-border bg-surface-elevated px-2 py-0.5 text-[11px]"
                      >
                        <AccountBadge platform={acc.platform} name={acc.name} username={acc.username} iconClassName="h-3 w-3" />
                      </span>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                  <span className="inline-flex items-center gap-1">
                    <Folder className="h-3.5 w-3.5" />
                    {r.folderName || "Folder"}
                  </span>
                  {r.useAi && <span>AI: {r.allowUnreviewedAi ? "Auto-publish" : "Draft only"}</span>}
                  {r.defaultAiGenerated && <span>AI label default: ON</span>}
                  {r.lastRunAt && <span>Last run: {new Date(r.lastRunAt).toLocaleString()}</span>}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => startEdit(r)}
                  className="studio-btn-secondary py-1.5 px-3 text-xs"
                  aria-label={`Edit rule ${r.name}`}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  Edit
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await api.toggleAutomationRule(r.id, !r.paused);
                    await load();
                  }}
                  className="studio-btn-secondary py-1.5 px-3 text-xs"
                >
                  {r.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                  {r.paused ? "Resume" : "Pause"}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!confirm(`Delete automation rule "${r.name}"?`)) return;
                    await api.deleteAutomationRule(r.id);
                    await load();
                  }}
                  aria-label={`Delete rule ${r.name}`}
                  className="studio-btn-ghost p-2 text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
