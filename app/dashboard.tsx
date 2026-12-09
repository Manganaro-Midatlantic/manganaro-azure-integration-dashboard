"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import type {
	ActivityGroup,
	ActivityRun,
	DashboardData,
	IntegrationRun,
} from "@/lib/types";
import { clamp, flatten, fmtDuration, fmtTime } from "@/lib/format";
import {
	card,
	CollapsedRail,
	DragHandle,
	EmptyHint,
	HttpStatusPill,
	PanelTitle,
	resultRows,
	ResultTable,
	SqlView,
	StatusDot,
	StatusPill,
} from "@/components/ui";
import { RunNowButton } from "@/components/saved-runs";
import { DayPicker, IntegrationList } from "@/components/dashboard-panels";
import { getResolvedFlags, setResolved } from "@/app/actions";

export default function Dashboard({
	data: initialData,
}: {
	data: DashboardData;
}) {
	const [data, setData] = useState<DashboardData>(initialData);
	const [loadingDay, setLoadingDay] = useState<string | null>(null);
	// Client-side cache of already-fetched days so re-visits are instant.
	// Seeded with the server-rendered initial day.
	const dayCache = useRef<Map<string, DashboardData>>(
		new Map(
			initialData.currentDay
				? [[initialData.currentDay, initialData]]
				: [],
		),
	);

	const availableDays = useRef(initialData.availableDays);

	const switchDay = useCallback(
		async (day: string, push = true) => {
			if (day === data.currentDay) return;
			if (push) window.history.pushState(null, "", `/?day=${day}`);

			const apply = (d: DashboardData) =>
				setData({ ...d, availableDays: availableDays.current });

			const cached = dayCache.current.get(day);
			if (cached) {
				apply(cached);
				return;
			}
			setLoadingDay(day);
			try {
				const res = await fetch(`/api/day?day=${day}`);
				if (!res.ok) throw new Error(`Failed to load ${day}`);
				const next: DashboardData = await res.json();
				dayCache.current.set(day, next);
				apply(next);
			} finally {
				setLoadingDay(null);
			}
		},
		[data.currentDay],
	);

	// Keep browser back/forward in sync — re-switch to the day in the URL.
	useEffect(() => {
		const onPop = () => {
			const day = new URLSearchParams(window.location.search).get("day");
			if (day) switchDay(day, false);
		};
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, [switchDay]);

	const [selectedRunId, setSelectedRunId] = useState<string | undefined>(
		undefined,
	);
	const [selectedActivityId, setSelectedActivityId] = useState<string | null>(
		null,
	);

	// Persisted per-day, per-integration "resolved" marker for runs with errors.
	const [resolvedFlags, setResolvedFlags] = useState<Record<string, { note: string }>>(
		{},
	);
	const [notePrompt, setNotePrompt] = useState<{ runId: string; text: string } | null>(null);
	useEffect(() => {
		const day = data.currentDay;
		let alive = true;
		(day ? getResolvedFlags(day) : Promise.resolve({})).then((flags) => {
			if (alive) setResolvedFlags(flags);
		});
		return () => {
			alive = false;
		};
	}, [data.currentDay]);

	const saveResolved = useCallback(
		(runId: string, resolved: boolean, note = "") => {
			const day = data.currentDay;
			if (!day) return;
			const prevInfo = resolvedFlags[runId];
			setResolvedFlags((prev) => {
				const n = { ...prev };
				if (resolved) n[runId] = { note };
				else delete n[runId];
				return n;
			});
			setResolved(day, runId, resolved, note).then((res) => {
				if ("error" in res) {
					setResolvedFlags((prev) => {
						const n = { ...prev };
						if (prevInfo) n[runId] = prevInfo;
						else delete n[runId];
						return n;
					});
				}
			});
		},
		[data.currentDay, resolvedFlags],
	);

	// When viewing a captured run log, remember the view to return to.
	const [logView, setLogView] = useState<{
		path: string;
		prev: DashboardData;
	} | null>(null);

	const showRunLog = useCallback(
		(logData: DashboardData, path: string) => {
			// Keep the original day as the return target even across log→log jumps.
			setLogView((cur) => ({ path, prev: cur?.prev ?? data }));
			setData({ ...logData, availableDays: availableDays.current });
			setSelectedRunId(logData.runs[0]?.id); // auto-open so activities show
			setSelectedActivityId(null);
		},
		[data],
	);

	const exitLogView = useCallback(() => {
		setLogView((cur) => {
			if (cur) {
				setData(cur.prev);
				setSelectedRunId(undefined);
				setSelectedActivityId(null);
			}
			return null;
		});
	}, []);

	const [errorsOnly, setErrorsOnly] = useState(false);
	const [theme, setTheme] = useState<"dark" | "light">(() =>
		typeof window !== "undefined" && localStorage.getItem("theme") === "light"
			? "light"
			: "dark",
	);
	useEffect(() => {
		document.documentElement.classList.toggle("light", theme === "light");
		localStorage.setItem("theme", theme);
	}, [theme]);
	const [search, setSearch] = useState("");
	const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());

	// Resizable + collapsible columns
	const [sidebarWidth, setSidebarWidth] = useState(320);
	const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
	const [inspectorHeight, setInspectorHeight] = useState(300);

	const [panelPct, setPanelPct] = useState({
		request: 33,
		body: 33,
		response: 34,
	});
	const [collapsedPanels, setCollapsedPanels] = useState<Set<string>>(
		new Set(),
	);
	const dragBase = useRef(0);
	const inspectorRef = useRef<HTMLDivElement>(null);

	const selectedRun: IntegrationRun | undefined = data.runs.find(
		(r) => r.id === selectedRunId,
	);

	const visibleRuns = useMemo(
		() =>
			errorsOnly ? data.runs.filter((r) => r.errorCount > 0) : data.runs,
		[data.runs, errorsOnly],
	);

	const selectedActivity: ActivityRun | null = useMemo(() => {
		if (!selectedRun || !selectedActivityId) return null;
		for (const g of selectedRun.groups) {
			const hit = g.activities.find((a) => a.id === selectedActivityId);
			if (hit) return hit;
		}
		return null;
	}, [selectedRun, selectedActivityId]);

	const searchLower = search.trim().toLowerCase();
	const matchesSearch = (a: ActivityRun) =>
		!searchLower ||
		a.activityName.toLowerCase().includes(searchLower) ||
		(a.url ?? "").toLowerCase().includes(searchLower) ||
		a.bodyRaw.toLowerCase().includes(searchLower) ||
		a.errorMessages.some((m) => m.toLowerCase().includes(searchLower));

	function visibleActivities(g: ActivityGroup): ActivityRun[] {
		let list = g.activities;
		if (errorsOnly) list = list.filter((a) => a.status !== "Succeeded");
		if (searchLower) list = list.filter(matchesSearch);
		return list;
	}

	// Flat lists render without a dropdown; record/script groups are collapsible.
	const isFlatGroup = (g: ActivityGroup) =>
		!g.isRecordGroup && g.activities.some((a) => a.recordMeta.length > 0);

	// Ordered list of selectable record rows, in display order, for keyboard nav.
	const navActivities: ActivityRun[] = [];
	if (selectedRun) {
		for (const g of selectedRun.groups) {
			if (g.activityType === "ForEach") continue;
			navActivities.push(...visibleActivities(g));
		}
	}
	// Keep the latest list/selection reachable from the (once-registered) key handler.
	const navRef = useRef({ list: navActivities, selId: selectedActivityId });
	useEffect(() => {
		navRef.current = { list: navActivities, selId: selectedActivityId };
	});

	// Arrow up/down moves the selection through the records.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")
				return;
			const { list, selId } = navRef.current;
			if (list.length === 0) return;
			e.preventDefault();
			const idx = list.findIndex((a) => a.id === selId);
			const step = e.key === "ArrowDown" ? 1 : -1;
			const nextIdx =
				idx === -1
					? 0
					: Math.min(list.length - 1, Math.max(0, idx + step));
			const next = list[nextIdx];
			if (!next) return;
			setSelectedActivityId(next.id);
			// Auto-expand the containing collapsible group so the row is visible.
			const grp = selectedRun?.groups.find((g) =>
				g.activities.some((a) => a.id === next.id),
			);
			if (grp && grp.activityType !== "ForEach" && !isFlatGroup(grp)) {
				setOpenGroups((prev) =>
					prev.has(grp.name) ? prev : new Set(prev).add(grp.name),
				);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [selectedRun]);

	// Keep the selected row scrolled into view as the selection moves.
	useEffect(() => {
		if (!selectedActivityId) return;
		document
			.querySelector(`[data-aid="${CSS.escape(selectedActivityId)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [selectedActivityId]);

	// Reset the activity-log scroll to the top when switching integrations.
	const activityLogRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		activityLogRef.current?.scrollTo({ top: 0 });
	}, [selectedRunId]);

	function selectRun(run: IntegrationRun) {
		setSelectedRunId(run.id);
		setSelectedActivityId(null);
		// Start with every group collapsed, regardless of error state.
		setOpenGroups(new Set());
	}

	function toggleGroup(name: string) {
		setOpenGroups((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	}

	function togglePanel(name: string) {
		setCollapsedPanels((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	}

	function resizePanel(name: "request" | "body", deltaPx: number) {
		const containerWidth = inspectorRef.current?.offsetWidth ?? 1200;
		const deltaPct = (deltaPx / containerWidth) * 100;
		setPanelPct((prev) => ({
			...prev,
			[name]: clamp(dragBase.current + deltaPct, 12, 70),
		}));
	}

	const fieldRows = selectedActivity ? flatten(selectedActivity.body) : [];
	// SELECT rows (Script/Lookup) rendered as a table instead of raw output JSON.
	const rows = selectedActivity ? resultRows(selectedActivity.output) : null;

	const requestCollapsed = collapsedPanels.has("Request");
	const bodyCollapsed = collapsedPanels.has("Body");
	const responseCollapsed = collapsedPanels.has("Response");
	const bodyTitle = selectedActivity?.sql ? "SQL" : "Body";

	return (
		<div className="flex flex-col h-screen bg-linear-to-br from-slate-950 via-slate-900 to-slate-950 text-slate-300 text-sm">
			{/* Header */}
			<header className="flex items-center gap-4 border-b border-slate-700/40 bg-linear-to-b from-slate-900/40 to-transparent px-5 py-3">
				<div className="flex items-center gap-3">
					<Image
						src="/favicon.ico"
						alt="logo"
						width={45}
						height={45}
						className="rounded-lg"
					/>
					<div>
						<h1 className="text-lg font-bold leading-tight tracking-tight text-slate-200">
							Manganaro Viewpoint to Rhumbix Integration Dashboard
						</h1>
						<p className="text-xs text-slate-400 leading-tight">
							Azure Data Factory · {data.generatedFrom}
						</p>
					</div>
				</div>

				<div className="ml-auto flex items-center gap-2">
					<input
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder="Search activities, payloads, errors…"
						className="w-72 rounded-full border border-slate-600/50 bg-slate-800/70 px-4 py-1.5 text-sm text-slate-200 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500"
					/>
					<button
						onClick={() => setErrorsOnly(!errorsOnly)}
						className={`rounded-full px-4 py-1.5 text-sm font-medium border transition-colors ${
							errorsOnly
								? "bg-red-600 text-white border-red-600"
								: "bg-slate-800 text-slate-300 border-slate-600/60 hover:bg-slate-700"
						}`}
					>
						Errors only
					</button>
					<div className="relative inline-flex shrink-0">
						<input
							type="checkbox"
							id="dn-toggle"
							className="dn-toggle-checkbox"
							checked={theme === "dark"}
							onChange={() =>
								setTheme((t) => (t === "dark" ? "light" : "dark"))
							}
						/>
						<label
							htmlFor="dn-toggle"
							className="dn-toggle-label"
							title="Toggle light/dark mode"
						>
							<span className="dn-toggle-label-background" />
						</label>
					</div>
					<div className="flex items-center gap-2 pl-3 ml-1 border-l border-slate-700/40">
						<span className="inline-flex items-center gap-1.5 rounded-full bg-slate-700/40 px-3 py-1 text-xs ring-1 ring-inset ring-slate-600/40">
							<span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
							<b className="font-semibold text-slate-100">
								{data.totalActivities}
							</b>
							<span className="text-slate-400">records</span>
						</span>
						<span
							className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs ring-1 ring-inset ${
								data.totalErrors > 0
									? "bg-red-500/10 text-red-300 ring-red-500/25"
									: "bg-emerald-500/10 text-emerald-300 ring-emerald-500/25"
							}`}
						>
							<span
								className={`h-1.5 w-1.5 rounded-full ${
									data.totalErrors > 0
										? "bg-red-400"
										: "bg-emerald-400"
								}`}
							/>
							<b className="font-semibold">{data.totalErrors}</b>
							<span className="opacity-75">errors</span>
						</span>
					</div>
				</div>
			</header>

			{logView && (
				<div className="flex items-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 shrink-0">
					<span className="text-base leading-none">📄</span>
					<span className="text-sm text-amber-100">
						Viewing saved run log
						<span className="ml-2 font-semibold">
							{(() => {
								const [pipe, file] = logView.path.split("/");
								const m = file?.match(
									/(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})/,
								);
								return m
									? `${pipe} · ${m[1]} ${m[2]}:${m[3]}`
									: logView.path;
							})()}
						</span>
					</span>
					<button
						onClick={exitLogView}
						className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-slate-700 px-3.5 py-1.5 text-sm font-semibold text-slate-100 ring-1 ring-slate-500/40 transition hover:bg-slate-600"
					>
						← Back to dashboard
					</button>
				</div>
			)}

			{!logView && (
				<DayPicker
					availableDays={data.availableDays}
					currentDay={data.currentDay}
					loadingDay={loadingDay}
					onSwitchDay={switchDay}
				/>
			)}

			<div className="flex flex-1 p-3 min-h-0">
				{/* Integrations list */}
				{sidebarCollapsed ? (
					<>
						<CollapsedRail
							title="Integrations"
							onExpand={() => setSidebarCollapsed(false)}
						/>
						<div className="w-3 shrink-0" />
					</>
				) : (
					<>
						<aside
							style={{ width: sidebarWidth }}
							className={`shrink-0 flex flex-col min-h-0 ${card}`}
						>
							<PanelTitle
								title="Integrations"
								onCollapse={() => setSidebarCollapsed(true)}
							/>
							<IntegrationList
								runs={visibleRuns}
								selectedRunId={selectedRunId}
								onSelect={selectRun}
								resolved={resolvedFlags}
							/>
						</aside>
						<DragHandle
							orientation="col"
							onStart={() => (dragBase.current = sidebarWidth)}
							onDelta={(d) =>
								setSidebarWidth(
									clamp(dragBase.current + d, 200, 560),
								)
							}
						/>
					</>
				)}

				{/* Right side */}
				<div className="flex-1 flex flex-col min-w-0 min-h-0">
					{/* Run summary */}
					{selectedRun && (
						<section
							key={selectedRun.id}
							className={`flex items-center gap-4 px-4 py-3 mb-3 fade-in-up ${card}`}
						>
							<StatusPill
								ok={selectedRun.errorCount === 0}
								label={
									selectedRun.errorCount === 0
										? "Completed"
										: "Completed with errors"
								}
							/>
							<span className="text-slate-300 truncate">
								{selectedRun.childPipeline}
							</span>
							{!logView && (
								<RunNowButton
									pipeline={selectedRun.childPipeline}
									onShowLog={showRunLog}
								/>
							)}
							{selectedRun.errorCount > 0 && data.currentDay && (
								<label
									className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-semibold shadow-sm cursor-pointer ${
										resolvedFlags[selectedRun.id]
											? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
											: "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
									}`}
								>
									<input
										type="checkbox"
										checked={!!resolvedFlags[selectedRun.id]}
										onChange={() =>
											resolvedFlags[selectedRun.id]
												? saveResolved(selectedRun.id, false)
												: setNotePrompt({ runId: selectedRun.id, text: "" })
										}
										className="h-4 w-4 accent-emerald-500"
									/>
									Resolved?
								</label>
							)}
							{notePrompt && createPortal(
								<div
									className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
									onClick={() => setNotePrompt(null)}
								>
									<form
										className="w-full max-w-md rounded-xl bg-slate-900 p-5 ring-1 ring-slate-700 shadow-xl"
										onClick={(e) => e.stopPropagation()}
										onSubmit={(e) => {
											e.preventDefault();
											saveResolved(notePrompt.runId, true, notePrompt.text.trim());
											setNotePrompt(null);
										}}
									>
										<h3 className="mb-3 font-semibold text-slate-100">Resolution note</h3>
										<textarea
											autoFocus
											rows={4}
											maxLength={2000}
											value={notePrompt.text}
											onChange={(e) => setNotePrompt({ ...notePrompt, text: e.target.value })}
											onKeyDown={(e) => {
												if (e.key === "Enter" && !e.shiftKey) {
													e.preventDefault();
													e.currentTarget.form?.requestSubmit();
												}
											}}
											placeholder="What fixed it? (optional)"
											className="w-full rounded-lg bg-slate-800 p-2 text-sm text-slate-100 ring-1 ring-slate-600 focus:outline-none focus:ring-emerald-500"
										/>
										<div className="mt-3 flex justify-end gap-2">
											<button type="button" onClick={() => setNotePrompt(null)} className="rounded-lg px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-800">
												Cancel
											</button>
											<button type="submit" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-500">
												Mark resolved
											</button>
										</div>
									</form>
								</div>
							,document.body)}
							<div className="ml-auto flex items-center gap-2.5">
								{[
									[
										"Records",
										selectedRun.records,
										"from-sky-500/25 to-indigo-500/10 border-sky-400/20",
										"text-sky-200",
									],
									[
										"Success",
										selectedRun.successCount,
										"from-emerald-500/25 to-teal-500/10 border-emerald-400/20",
										"text-emerald-200",
									],
									[
										"Errors",
										selectedRun.errorCount,
										selectedRun.errorCount > 0
											? "from-rose-500/25 to-orange-500/10 border-rose-400/20"
											: "from-slate-700/25 to-slate-800/10 border-slate-600/20",
										selectedRun.errorCount > 0
											? "text-rose-200"
											: "text-slate-300",
									],
									[
										"Duration",
										fmtDuration(
											selectedRun.startMs,
											selectedRun.endMs,
										),
										"from-violet-500/25 to-fuchsia-500/10 border-violet-400/20",
										"text-violet-200",
									],
								].map(([label, value, grad, text]) => (
									<div
										key={label}
										className={`min-w-24 rounded-2xl border px-4 py-2.5 text-center bg-linear-to-br shadow-lg shadow-black/10 ${grad}`}
									>
										<div
											className={`text-2xl font-bold leading-none ${text}`}
										>
											{value}
										</div>
										<div className="mt-1 text-[10px] uppercase tracking-wider text-slate-300/60">
											{label}
										</div>
									</div>
								))}
							</div>
						</section>
					)}

					{selectedRun && resolvedFlags[selectedRun.id] && (
						<div className="rounded-xl bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-200 ring-1 ring-emerald-500/30">
							<span className="font-semibold">Resolved</span>
							{resolvedFlags[selectedRun.id].note ? (
								<span className="whitespace-pre-wrap"> — {resolvedFlags[selectedRun.id].note}</span>
							) : (
								<span className="text-emerald-300/60"> (no note)</span>
							)}
						</div>
					)}

					{/* Activity groups */}
					<section className={`flex-1 flex flex-col min-h-0 ${card}`}>
						<PanelTitle title="Activity Log">
							{selectedRun?.groups.some(
								(g) =>
									g.activityType !== "ForEach" &&
									!isFlatGroup(g),
							) && (
								<div className="ml-auto flex items-center gap-1.5">
									<button
										onClick={() =>
											setOpenGroups(
												new Set(
													selectedRun.groups
														.filter(
															(g) =>
																g.activityType !==
																	"ForEach" &&
																!isFlatGroup(g),
														)
														.map((g) => g.name),
												),
											)
										}
										className="rounded-md px-2 py-0.5 text-[11px] font-medium text-slate-400 hover:bg-slate-700/40 hover:text-slate-200"
									>
										Expand all
									</button>
									<button
										onClick={() => setOpenGroups(new Set())}
										className="rounded-md px-2 py-0.5 text-[11px] font-medium text-slate-400 hover:bg-slate-700/40 hover:text-slate-200"
									>
										Collapse all
									</button>
								</div>
							)}
						</PanelTitle>
						<div
							ref={activityLogRef}
							className="flex-1 overflow-y-auto"
						>
							{selectedRun?.groups.map((group) => {
								const list = visibleActivities(group);
								if (
									(errorsOnly || searchLower) &&
									list.length === 0
								)
									return null;
								const open = openGroups.has(group.name);

								// ForEach loops are containers, not records — show them as a flat
								// summary line with their item count instead of a collapsible group.
								if (group.activityType === "ForEach") {
									return list.map((a) => {
										const failed = a.status !== "Succeeded";
										const items =
											a.metrics.find(
												([k]) => k === "items",
											)?.[1] ?? "0";
										return (
											<div
												key={a.id}
												className="flex items-center gap-2.5 px-4 py-2 border-b border-slate-700/40 last:border-0 bg-slate-800/40"
											>
												<span className="w-3" />
												<StatusDot ok={!failed} />
												<span className="text-slate-400">
													{a.activityName}
												</span>
												<span className="rounded-full bg-blue-500/10 text-blue-400 px-2.5 py-0.5 text-xs font-semibold">
													{items}{" "}
													{items === "1"
														? "item"
														: "items"}
												</span>
												{failed && (
													<span className="text-xs text-red-400 font-medium">
														loop failed — see
														records below
													</span>
												)}
												<span className="ml-auto text-xs text-slate-400">
													{fmtDuration(
														a.startMs,
														a.endMs,
													)}
												</span>
											</div>
										);
									});
								}

								// Single-step integrations (cost codes, budgets, projects):
								// no dropdown — just a flat, clickable list of record rows.
								const isFlatRecordList =
									!group.isRecordGroup &&
									group.activities.some(
										(a) => a.recordMeta.length > 0,
									);
								if (isFlatRecordList) {
									return (
										<table
											key={group.name}
											className="w-full text-xs"
										>
											<tbody>
												{list.map((a) => {
													const failed =
														a.status !==
														"Succeeded";
													const selected =
														a.id ===
														selectedActivityId;
													const meta = a.recordMeta
														.map(
															([k, v]) =>
																`${k.replace(/[:\s]+$/, "")}: ${v}`,
														)
														.join(" · ");
													return (
														<tr
															key={a.id}
															data-aid={a.id}
															onClick={() =>
																setSelectedActivityId(
																	a.id,
																)
															}
															className={`cursor-pointer border-b border-slate-700/40 last:border-0 transition-colors ${
																selected
																	? "bg-blue-500/15 shadow-[inset_3px_0_0_0_#60a5fa]"
																	: failed
																		? "bg-red-500/5 hover:bg-red-500/10"
																		: "hover:bg-slate-700/30"
															}`}
														>
															<td className="pl-8 pr-2 py-1.5 w-8">
																<StatusDot
																	ok={!failed}
																/>
															</td>
															<td className="px-2 py-1.5 whitespace-nowrap font-mono text-slate-400">
																{fmtTime(
																	a.startMs,
																)}
															</td>
															<td className="px-2 py-1.5 whitespace-nowrap">
																{a.httpStatus && (
																	<HttpStatusPill
																		code={
																			a.httpStatus
																		}
																	/>
																)}
															</td>
															<td
																className={`w-full px-2 py-1.5 truncate ${
																	failed
																		? "text-red-400 font-medium"
																		: "text-slate-400"
																}`}
															>
																{failed
																	? (a
																			.errorMessages[0] ??
																		"Failed — no error detail logged")
																	: meta ||
																		"Completed"}
															</td>
															<td className="px-2 py-1.5 whitespace-nowrap text-right text-slate-400">
																{fmtDuration(
																	a.startMs,
																	a.endMs,
																)}
															</td>
														</tr>
													);
												})}
											</tbody>
										</table>
									);
								}

								return (
									<div
										key={group.name}
										className="border-b border-slate-700/40 last:border-0"
									>
										<button
											onClick={() =>
												toggleGroup(group.name)
											}
											className="w-full flex items-center gap-2.5 px-4 py-2 hover:bg-slate-700/30 text-left"
										>
											<span
												className={`text-slate-400 text-xs transition-transform ${
													open ? "rotate-90" : ""
												}`}
											>
												▶
											</span>
											<StatusDot
												ok={group.errorCount === 0}
											/>
											<span className="font-medium text-slate-200">
												{group.name}
											</span>
											{group.activityType && (
												<span className="rounded bg-slate-700/60 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-300">
													{group.activityType}
												</span>
											)}
											<span className="ml-auto text-xs text-slate-400">
												{list.length}
												{list.length !==
													group.activities.length &&
													` of ${group.activities.length}`}{" "}
												{group.isRecordGroup
													? list.length === 1
														? "step"
														: "steps"
													: "records"}
												{group.errorCount > 0 && (
													<span className="text-red-400 font-semibold">
														{" "}
														· {
															group.errorCount
														}{" "}
														failed
													</span>
												)}
											</span>
										</button>
										{open && (
											<table className="w-full text-xs">
												<tbody>
													{list.map((a) => {
														const failed =
															a.status !==
															"Succeeded";
														const selected =
															a.id ===
															selectedActivityId;
														return (
															<tr
																key={a.id}
																data-aid={a.id}
																onClick={() =>
																	setSelectedActivityId(
																		a.id,
																	)
																}
																className={`cursor-pointer border-t border-slate-700/40 transition-colors ${
																	selected
																		? "bg-blue-500/15 shadow-[inset_3px_0_0_0_#60a5fa]"
																		: failed
																			? "bg-red-500/5 hover:bg-red-500/10"
																			: "hover:bg-slate-700/30"
																}`}
															>
																<td className="pl-11 pr-2 py-1.5 w-8">
																	<StatusDot
																		ok={
																			!failed
																		}
																	/>
																</td>
																<td className="px-2 py-1.5 whitespace-nowrap font-mono text-slate-400">
																	{fmtTime(
																		a.startMs,
																	)}
																</td>
																<td className="px-2 py-1.5 whitespace-nowrap">
																	{a.httpStatus && (
																		<HttpStatusPill
																			code={
																				a.httpStatus
																			}
																		/>
																	)}
																</td>
																<td
																	className={`w-full px-2 py-1.5 truncate ${
																		failed
																			? "text-red-400 font-medium"
																			: "text-slate-400"
																	}`}
																>
																	{group.isRecordGroup
																		? failed
																			? `${a.activityName} — ${a.errorMessages[0] ?? "Failed"}`
																			: a.activityName
																		: failed
																			? (a
																					.errorMessages[0] ??
																				"Failed — no error detail logged")
																			: a
																						.recordMeta
																						.length >
																				  0
																				? a.recordMeta
																						.map(
																							([
																								k,
																								v,
																							]) =>
																								`${k} ${v}`,
																						)
																						.join(
																							" · ",
																						)
																				: a
																							.metrics
																							.length >
																					  0
																					? a.metrics
																							.map(
																								([
																									k,
																									v,
																								]) =>
																									`${k} ${v}`,
																							)
																							.join(
																								" · ",
																							)
																					: "Completed"}
																</td>
																<td className="px-2 py-1.5 whitespace-nowrap text-right text-slate-400">
																	{fmtDuration(
																		a.startMs,
																		a.endMs,
																	)}
																</td>
															</tr>
														);
													})}
												</tbody>
											</table>
										)}
									</div>
								);
							})}
							{!selectedRun && (
								<div className="flex h-full flex-col items-center justify-center gap-3 py-16 text-slate-500">
									<svg
										xmlns="http://www.w3.org/2000/svg"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.5"
										className="h-10 w-10 opacity-40"
									>
										<rect
											x="3"
											y="4"
											width="18"
											height="16"
											rx="2"
										/>
										<path d="M3 9h18M8 14h8M8 17h5" />
									</svg>
									<p className="text-sm">
										Select an integration to view its
										activity.
									</p>
								</div>
							)}
							{selectedRun && navActivities.length === 0 && (
								<EmptyHint
									label={
										searchLower
											? `No results for "${search.trim()}"`
											: errorsOnly
												? "No errors in this integration."
												: "No records to show."
									}
								/>
							)}
						</div>
					</section>

					{/* Inspector height handle */}
					<DragHandle
						orientation="row"
						onStart={() => (dragBase.current = inspectorHeight)}
						onDelta={(d) =>
							setInspectorHeight(
								clamp(dragBase.current - d, 120, 640),
							)
						}
					/>

					{/* Record inspector */}
					<div
						ref={inspectorRef}
						style={{ height: inspectorHeight }}
						className="flex shrink-0 min-h-0"
					>
						{requestCollapsed ? (
							<CollapsedRail
								title="Request"
								onExpand={() => togglePanel("Request")}
							/>
						) : (
							<section
								style={{
									flexGrow: panelPct.request,
									flexBasis: 0,
								}}
								className={`flex flex-col min-w-0 min-h-0 ${card}`}
							>
								<PanelTitle
									title="Request"
									onCollapse={() => togglePanel("Request")}
								/>
								{selectedActivity ? (
									<div className="flex-1 overflow-auto">
										{selectedActivity.method && (
											<div className="flex items-center gap-2 px-4 py-2 border-b border-slate-700/50 text-xs">
												<span className="rounded-md bg-blue-500/10 text-blue-400 px-2 py-0.5 font-semibold font-mono">
													{selectedActivity.method}
												</span>
												<span
													className="truncate text-slate-400 font-mono"
													title={selectedActivity.url}
												>
													{selectedActivity.url?.replace(
														/^https?:\/\//,
														"",
													)}
												</span>
											</div>
										)}
										{fieldRows.length > 0 ? (
											<table className="w-full text-xs">
												<tbody>
													{fieldRows.map(
														([k, v], i) => (
															<tr
																key={`${k}-${i}`}
																className="border-b border-slate-700/40 last:border-0"
															>
																<td className="px-4 py-1.5 font-medium text-slate-400 whitespace-nowrap align-top">
																	{k}
																</td>
																<td className="px-3 py-1.5 break-all font-mono text-slate-200">
																	{v}
																</td>
															</tr>
														),
													)}
												</tbody>
											</table>
										) : (
											<p className="px-4 py-3 text-slate-400 text-xs">
												No request fields.
											</p>
										)}
									</div>
								) : (
									<EmptyHint label="Select a record to inspect its request." />
								)}
							</section>
						)}
						{!requestCollapsed && (
							<DragHandle
								orientation="col"
								onStart={() =>
									(dragBase.current = panelPct.request)
								}
								onDelta={(d) => resizePanel("request", d)}
							/>
						)}
						{requestCollapsed && <div className="w-3 shrink-0" />}

						{bodyCollapsed ? (
							<CollapsedRail
								title={bodyTitle}
								onExpand={() => togglePanel("Body")}
							/>
						) : (
							<section
								style={{
									flexGrow: panelPct.body,
									flexBasis: 0,
								}}
								className={`flex flex-col min-w-0 min-h-0 ${card}`}
							>
								<PanelTitle
									title={bodyTitle}
									onCollapse={() => togglePanel("Body")}
								/>
								{selectedActivity?.sql ? (
									<SqlView sql={selectedActivity.sql} />
								) : selectedActivity ? (
									<pre className="flex-1 overflow-auto px-4 py-3 text-xs font-mono text-slate-200 whitespace-pre-wrap">
										{selectedActivity.bodyRaw}
									</pre>
								) : (
									<EmptyHint label="Select a record to view its payload." />
								)}
							</section>
						)}
						{!bodyCollapsed && (
							<DragHandle
								orientation="col"
								onStart={() =>
									(dragBase.current = panelPct.body)
								}
								onDelta={(d) => resizePanel("body", d)}
							/>
						)}
						{bodyCollapsed && <div className="w-3 shrink-0" />}

						{responseCollapsed ? (
							<CollapsedRail
								title="Response"
								onExpand={() => togglePanel("Response")}
							/>
						) : (
							<section
								style={{
									flexGrow: panelPct.response,
									flexBasis: 0,
								}}
								className={`flex flex-col min-w-0 min-h-0 ${card}`}
							>
								<PanelTitle
									title="Response"
									onCollapse={() => togglePanel("Response")}
								/>
								{selectedActivity ? (
									<div className="flex-1 overflow-auto px-4 py-3 space-y-3">
										<div className="flex items-center gap-2 flex-wrap">
											<StatusPill
												ok={
													selectedActivity.status ===
													"Succeeded"
												}
												label={selectedActivity.status}
											/>
											{selectedActivity.httpStatus && (
												<HttpStatusPill
													code={
														selectedActivity.httpStatus
													}
												/>
											)}
											{selectedActivity.metrics
												.filter(
													([k]) =>
														!rows ||
														(k !==
															"resultSetCount" &&
															k !==
																"recordsAffected"),
												)
												.map(([k, v]) => (
													<span
														key={k}
														className="rounded-full bg-slate-700/60 px-2.5 py-0.5 text-xs text-slate-300"
													>
														{k}{" "}
														<b className="text-slate-100">
															{v}
														</b>
													</span>
												))}
										</div>
										{selectedActivity.errorMessages.length >
											0 && (
											<ul className="rounded-lg bg-red-500/10 border border-red-500/20 px-3 py-2 space-y-1">
												{selectedActivity.errorMessages.map(
													(m, i) => (
														<li
															key={i}
															className="text-xs text-red-400 font-medium"
														>
															{m}
														</li>
													),
												)}
											</ul>
										)}
										{rows ? (
											<ResultTable rows={rows} />
										) : !selectedActivity.sql &&
										  selectedActivity.outputRaw ? (
											<pre className="text-xs font-mono text-slate-300 whitespace-pre-wrap">
												{selectedActivity.outputRaw}
											</pre>
										) : (
											selectedActivity.errorMessages
												.length === 0 && (
												<p className="text-xs text-slate-400">
													No response payload.
												</p>
											)
										)}
									</div>
								) : (
									<EmptyHint label="Select a record to view its response." />
								)}
							</section>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
