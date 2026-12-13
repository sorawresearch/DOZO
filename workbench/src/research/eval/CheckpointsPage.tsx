// Checkpoints: every saved model in the workspace, from the numerical training queue and the VLA run registry.
// Reads the checkpoint catalog (GET /api/training/checkpoints) and dataset versions (GET /api/data/versions).
// The operator can search and filter the library, Favorites, Trash and deletion history, select two or three
// policy checkpoints for Compare checkpoints, open a checkpoint's page or its Manage dialog, test a dynamics
// model's predictions and browse the lineage. Filters, sort and the compare selection live in the query string.
import { routeHref } from "../../routes";
import { LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { useEffect, useState } from "react";
import { site } from "../../site";
import {
  Banner,
  EmptyState,
  Icon,
  PageHeader,
  Time,
  useTimeFormat,
} from "../../ui";
import { usePoll } from "../../data";
import { recordHref } from "../api";
import {
  COMPARE_LIMIT,
  checkpointHref,
  compareHref,
  readParam,
  seriesColor,
  useSearchParam,
  useVersions,
  writeParams,
} from "./evalData";
import "./eval.css";

import { NumericalInference } from "../NumericalInference";
import { CheckpointDetails } from "./CheckpointDetails";
import { CheckpointPage } from "./CheckpointPage";
import { checkpointPath as path, checkpointTitle as name, inferenceJob, bytes, performance, compareBlocker,
  datasetLabel, type Checkpoint, type Catalog } from "./checkpointData";

/** One checkpoint as the lineage tree needs it. */
type Row = {
  id: string;
  name: string;
  dataset: string;
  /** The published base model, or "From scratch"; VLA checkpoints are grouped by it. */
  parent: string;
  /** The checkpoint this one was fine-tuned from (dynamics models only). */
  parentId: string | null;
  /** The label on the edge into this node: "pre-train" or "fine-tune". */
  edge: string;
  /** A policy checkpoint (OpenVLA adapter or foundation), as opposed to a dynamics model. */
  vla: boolean;
  /** Creation time in UNIX seconds; the tree lists siblings oldest first. */
  created: number;
  score: string;
  metric: string;
  color: string;
};
/** Rows per page of the checkpoint table. */
const pageSize = 12;

/** The checkpoint list, or one checkpoint's page when the URL names it (`?checkpoint=<id>`). Keyed by the ID so
 * moving between checkpoint pages starts each with fresh state. */
export default function CheckpointsPage() {
  const id = useSearchParam("checkpoint");
  return id ? <CheckpointPage key={id} id={id} /> : <CheckpointList />;
}

/** The searchable checkpoint table with its compare selection, Manage dialog and lineage. */
function CheckpointList() {
  const time = useTimeFormat();
  // Incremented to force a fresh catalog read after a card write.
  const [refresh, reload] = useState(0);
  const { data, error } = usePoll<Catalog>(
    path,
    site.ui.library_poll_ms,
    refresh,
  );
  const { data: versions } = useVersions();
  const records = data?.checkpoints ?? [];
  const [query, setQuery] = useState(readParam("q")),
    [recipe, setRecipe] = useState(readParam("recipe"));
  const [tag, setTag] = useState(readParam("tag")),
    [scope, setScope] = useState(readParam("scope") || "active");
  const [evaluated, setEvaluated] = useState(readParam("evaluation")),
    [order, setOrder] = useState(readParam("sort") || "recent");
  // The compare selection as the operator made it. It may name checkpoints that cannot be compared now (missing,
  // in Trash or a dynamics model); those stay in the URL but are left out of `selected` below.
  const [picked, pick] = useState(
    () => new Set(readParam("runs").split(",").filter(Boolean)),
  );
  const [page, setPage] = useState(0),
    [inspecting, inspect] = useState(""),
    [predicting, predict] = useState("");
  useEffect(
    () =>
      writeParams({
        q: query,
        recipe,
        tag,
        scope,
        evaluation: evaluated,
        sort: order,
        runs: [...picked].join(","),
      }),
    [query, recipe, tag, scope, evaluated, order, picked],
  );
  // Any filter or sort change returns to the first page.
  useEffect(() => setPage(0), [query, recipe, tag, scope, evaluated, order]);
  const dataset = (r: Checkpoint) => datasetLabel(r, versions?.versions);
  // Collections: the library (not in Trash), Favorites (starred library items), Trash (weights still stored) and
  // deletion history (weights purged, records kept).
  const active = records.filter((r) => !r.card.trashed);
  const trash = records.filter((r) => r.card.trashed && !r.card.purged);
  const scopeRows =
    scope === "trash"
      ? trash
      : scope === "deleted"
        ? records.filter((r) => r.card.purged)
        : scope === "favorites"
          ? active.filter((r) => r.card.starred)
          : active;
  const term = query.trim().toLowerCase();
  const shown = scopeRows.filter(
    (r) =>
      (!recipe || r.recipe === recipe) &&
      (!tag || r.card.tags.includes(tag)) &&
      (!evaluated || (evaluated === "benchmarked") === !!r.benchmarks.length) &&
      (!term ||
        [
          r.id,
          r.label,
          r.recipe,
          dataset(r),
          r.parent_id || r.base_model || "",
          ...r.card.tags,
        ].some((v) => v.toLowerCase().includes(term))),
  );
  // "recent" keeps the catalog's order, which the server sorts newest saved first. An unknown size sorts last.
  if (order === "size") shown.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  if (order === "name") shown.sort((a, b) => name(a).localeCompare(name(b)));
  // Clamp the page when a poll or filter leaves fewer rows than the page being shown.
  const pages = Math.max(1, Math.ceil(shown.length / pageSize)),
    pageIndex = Math.min(page, pages - 1);
  const selected = [...picked].filter((id) =>
    records.some((r) => r.id === id && !compareBlocker(r)),
  );
  const opened = records.find((r) => r.id === inspecting);
  const prediction = inferenceJob(records.find((r) => r.id === predicting));
  // One filter option per recipe, labeled with the last listed checkpoint label for that recipe.
  const recipes = [
    ...new Map(records.map((r) => [r.recipe, r.label])).entries(),
  ];
  const tags = [...new Set(records.flatMap((r) => r.card.tags))].sort();
  // The lineage follows the collection but not the search or filters, so a parent stays visible.
  const tree: Row[] = scopeRows.map((r) => ({
    id: r.id,
    name: name(r),
    dataset: dataset(r),
    created: r.created_at,
    parent: r.base_model || "From scratch",
    parentId: r.parent_id,
    vla: r.kind !== "dynamics",
    edge: r.stage === "pretrain" || r.recipe?.endsWith(".pretrain") ? "pre-train" : "fine-tune",
    score: performance(r)?.value ?? "",
    metric: performance(r)?.metric ?? "",
    color: seriesColor(r.id, records),
  }));
  return (
    <div className="page ev-page">
      <PageHeader title="Checkpoints">
        <span className="label">
          {data ? active.length : "—"} saved · {data ? trash.length : "—"} in Trash
        </span>
        {/* Compare needs two or three comparable selections; otherwise the disabled button has its reason beside it. */}
        {selected.length >= 2 && selected.length <= COMPARE_LIMIT ? (
          <a className="btn" href={compareHref(selected)}>
            <Icon name="compare" size={14} />
            Compare {selected.length} selected
          </a>
        ) : (
          <>
            <span className="label">
              {selected.length > COMPARE_LIMIT ? `Compare holds up to ${COMPARE_LIMIT} checkpoints. Clear ${selected.length - COMPARE_LIMIT}.`
                : `Select two or three policy checkpoints to compare.`}
            </span>
            <button className="btn" disabled>
              <Icon name="compare" size={14} />
              Compare {selected.length} selected
            </button>
          </>
        )}
      </PageHeader>
      {error && <Banner tone="danger">{error}</Banner>}
      <section className="ev-card" aria-label="Checkpoint list">
        <div className="ck-toolbar">
          <label className="search ev-search">
            <Icon name="search" size={16} />
            <input
              aria-label="Find a checkpoint"
              type="search"
              placeholder="Find a checkpoint"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <Select
            aria-label="Checkpoint collection"
            value={scope}
            onValueChange={setScope}
          >
            <option value="active">Library</option>
            <option value="favorites">Favorites</option>
            <option value="trash">Trash</option>
            <option value="deleted">Deletion history</option>
          </Select>
          <Select
            aria-label="Recipe"
            value={recipe}
            onValueChange={setRecipe}
          >
            <option value="">All recipes</option>
            {recipes.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by tag"
            value={tag}
            onValueChange={setTag}
          >
            <option value="">All tags</option>
            {tags.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </Select>
          <Select
            aria-label="Evaluation status"
            value={evaluated}
            onValueChange={setEvaluated}
          >
            <option value="">All evaluations</option>
            <option value="benchmarked">Benchmarked</option>
            <option value="unscored">No benchmark</option>
          </Select>
          <Select
            aria-label="Sort checkpoints"
            value={order}
            onValueChange={setOrder}
          >
            <option value="recent">Newest first</option>
            <option value="size">Largest first</option>
            <option value="name">Name A–Z</option>
          </Select>
        </div>
        {shown.some((r) => r.kind === "dynamics" && !r.card.trashed) && (
          <p className="label ck-comparison">
            Training compares dynamics runs with the same recipe and dataset version. Select two or three policy checkpoints to use Compare.
          </p>
        )}
        {/* A failed first read shows only the error banner; the table keeps its header while the first read is pending. */}
        {!data && error ? null : data && !shown.length ? (
          <EmptyState
            icon="checkpoint"
            title={
              scope === "trash"
                ? "Trash is empty or filtered"
                : records.some((c) => !c.card.trashed) ? "No matching checkpoints" : "No saved checkpoints yet"
            }
            action={scope !== "trash" && !records.some((c) => !c.card.trashed) && <a className="btn primary" href={routeHref("trainingRuns")}>Open Manage runs</a>}
          >
            Saved models appear here after an optimizer checkpoint is written.
          </EmptyState>
        ) : (
          <div className="table-scroll ck-registry">
            <table className="data-table ev-ck-table" aria-label="Checkpoint registry">
              <thead>
                <tr>
                  <th>
                    <span className="visually-hidden">Compare</span>
                  </th>
                  <th>Checkpoint</th>
                  <th>Dataset</th>
                  <th className="num">Performance</th>
                  <th className="num">Stored size</th>
                  <th className="num">Saved</th>
                  <th>
                    <span className="visually-hidden">Details</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {!data && <LoadingTableRow columns={7} label="Loading checkpoints…" />}
                {shown
                  .slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
                  .map((r) => {
                    const score = performance(r);
                    const blocked = compareBlocker(r);
                    return (
                      <tr key={r.id} aria-selected={selected.includes(r.id)}>
                        <td className="ck-select">
                          {r.kind === "dynamics" ? (
                            <Icon name="curve" size={16} />
                          ) : (
                            <input
                              type="checkbox"
                              aria-label={"Select " + name(r)}
                              aria-describedby={blocked ? "ck-why-" + r.id : undefined}
                              disabled={!!blocked}
                              checked={selected.includes(r.id)}
                              onChange={(e) => {
                                const next = new Set(picked);
                                if (e.target.checked) next.add(r.id);
                                else next.delete(r.id);
                                pick(next);
                              }}
                            />
                          )}
                        </td>
                        <td className="ck-name">
                          <a className="text-btn" href={checkpointHref(r.id)}>
                            {r.card.starred && <Icon name="star" size={12} />}{" "}
                            {name(r)}
                          </a>
                          <div className="label">
                            {r.card.tags.join(" · ") ||
                              (r.kind === "adapter"
                                ? "OpenVLA adapter"
                                : r.kind === "foundation" ? "Foundation checkpoint" : "Dynamics model")}
                          </div>
                          {blocked && r.kind !== "dynamics" && <div className="label ck-why" id={"ck-why-" + r.id}>{blocked}</div>}
                          {r.kind === "dynamics" && !r.card.trashed && (
                            <div className="ck-actions">
                              <a className="text-btn" href={recordHref("training", { view: "metrics", job: r.id })}>
                                View in Training
                              </a>
                              {inferenceJob(r) && (
                                <button className="text-btn" aria-label={"Test predictions with " + name(r)} onClick={() => predict(r.id)}>
                                  Test predictions
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td data-label="Dataset">{dataset(r)}</td>
                        <td className="num ck-performance">
                          {score ? <>
                            <span className="mono">{score.value}</span>
                            {score.unit && <span className="label"> {score.unit}</span>}
                            <div className="label" title={score.source + " · " + time.full(score.when)}>
                              {score.metric} · {score.source}
                            </div>
                          </> : <span className="label">Not evaluated</span>}
                        </td>
                        <td
                          className="num"
                          data-label="Stored size"
                          title={r.bytes === null ? "Some files are unavailable" : undefined}
                        >
                          {r.bytes === null ? <span className="label">Unavailable</span> : bytes(r.bytes)}
                        </td>
                        <td className="num" data-label="Saved"><Time at={r.saved_at} /></td>
                        <td className="ck-manage">
                          <button
                            className="btn sm"
                            onClick={() => inspect(r.id)}
                            aria-label={"Manage " + name(r)}
                          >
                            Manage
                          </button>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div className="ev-foot">
            <span className="label">
              {pageIndex * pageSize + 1}–
              {Math.min(shown.length, (pageIndex + 1) * pageSize)} of{" "}
              {shown.length}
            </span>
            <button
              className="btn sm"
              disabled={!pageIndex}
              onClick={() => setPage(pageIndex - 1)}
            >
              Previous
            </button>
            <button
              className="btn sm"
              disabled={pageIndex >= pages - 1}
              onClick={() => setPage(pageIndex + 1)}
            >
              Next
            </button>
          </div>
        )}
      </section>
      {!!tree.length && (
        <details className="ck-tree">
          <summary>Checkpoint lineage</summary>
          <Lineage rows={tree} picked={picked} />
        </details>
      )}
      {prediction && <NumericalInference job={prediction} onClose={() => predict("")} />}
      {opened && data && (
        <CheckpointDetails
          key={opened.id}
          item={opened}
          catalog={data}
          dataset={dataset(opened)}
          onReload={() => reload((n) => n + 1)}
          onClose={() => inspect("")}
        />
      )}
    </div>
  );
}

/** A lineage node and the checkpoints that started from it. */
type Tree = {
  node: {
    key: string;
    name: string;
    sub: string;
    score?: string;
    metric?: string;
    /** "Parent · <short ID>" or "From scratch" for a dynamics model; absent for VLA checkpoints and bases. */
    origin?: string;
    color: string;
    /** The checkpoint ID; absent for a VLA initialization node, which is not a checkpoint. */
    id?: string;
  };
  /** The label on the edge from the parent node. */
  edge?: string;
  children: Tree[];
};

/**
 * The checkpoint lineage: VLA checkpoints grouped under the published model they were initialized from, and each
 * dynamics model under the checkpoint it was fine-tuned from. A dynamics model whose parent is outside the current
 * collection becomes a root. Nodes in the compare selection are highlighted.
 * @param rows The checkpoints of the current collection.
 * @param picked The compare selection, by checkpoint ID.
 */
function Lineage({
  rows,
  picked,
}: {
  rows: Row[];
  picked: Set<string>;
}) {
  const byCreated = [...rows].sort((a, b) => a.created - b.created);
  const make = (r: Row): Tree => ({
    node: {
      key: r.id,
      id: r.id,
      name: r.name,
      sub: r.dataset,
      score: r.score,
      metric: r.metric,
      origin: r.vla ? undefined : r.parentId ? "Parent · " + r.parentId.slice(-6) : "From scratch",
      color: r.color,
    },
    edge: r.edge,
    children: byCreated.filter((c) => c.parentId === r.id).map(make),
  });
  const families: Tree[] = [];
  // Group VLA checkpoints by the initialization recorded by their native training run.
  const vla = byCreated.filter((r) => r.vla);
  for (const base of Array.from(new Set(vla.map((r) => r.parent))))
    families.push({
      node: {
        key: base,
        name: base.replace(" · pretrained", ""),
        sub: "Initialization",
        color: "var(--series-base)",
      },
      children: vla.filter((r) => r.parent === base).map(make),
    });
  for (const r of byCreated.filter(
    (r) => !r.vla && (!r.parentId || !rows.some((p) => p.id === r.parentId)),
  ))
    families.push(make(r));
  return (
    <section className="card ev-card ev-detail" aria-labelledby="lineage-title">
      <div className="ev-detail-head">
        <h2 id="lineage-title" className="h2">
          Lineage
        </h2>
        <span className="label">
          Which checkpoint each run started from, and the data it trained on
        </span>
      </div>
      <div className="table-scroll">
        <ul
          className="ev-lineage"
          style={{ margin: 0, padding: 0, listStyle: "none" }}
        >
          {families.map((f) => (
            <li key={f.node.key}>
              <Branch tree={f} picked={picked} />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** One lineage node and beside it (below it on a phone) the branches that started from it, each behind a labeled
 * edge. */
function Branch({
  tree,
  picked,
}: {
  tree: Tree;
  picked: Set<string>;
}) {
  const n = tree.node;
  return (
    <div className="ev-tree">
      <div
        className="ev-node"
        aria-current={n.id && picked.has(n.id) ? "true" : undefined}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className="dot" style={{ background: n.color }} />
          <span className="mono" style={{ fontSize: 13 }}>
            {n.name}
          </span>
        </span>
        {n.origin && <span className="label">{n.origin}</span>}
        <span className="label">{n.sub}</span>
        {n.metric && (
          <span className="score">
            {n.score}
            <span className="label" style={{ paddingLeft: 6 }}>
              {n.metric}
            </span>
          </span>
        )}
      </div>
      {tree.children.length > 0 && (
        <ul
          className="ev-tree-children"
          style={{ margin: 0, padding: 0, listStyle: "none" }}
          aria-label={"Started from " + n.name}
        >
          {tree.children.map((c) => (
            <li className="ev-tree" key={c.node.key}>
              <span className="ev-edge label mono" aria-hidden="true">
                <span>{c.edge}</span>
              </span>
              <Branch tree={c} picked={picked} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
