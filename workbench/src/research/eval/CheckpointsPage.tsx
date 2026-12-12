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
} from "../../ui";
import { usePoll } from "../../data";
import { recordHref, timestamp } from "../api";
import {
  pageHref,
  readParam,
  seriesColor,
  useVersions,
  writeParams,
} from "./evalData";
import "./eval.css";

import { NumericalInference } from "../NumericalInference";
import { CheckpointDetails } from "./CheckpointDetails";
import { checkpointPath as path, checkpointTitle as name, inferenceJob, bytes, metricLabel, formatScore, type Checkpoint, type Catalog } from "./checkpointData";

type Row = {
  id: string;
  name: string;
  dataset: string;
  parent: string;
  parentId: string | null;
  edge: string;
  vla: boolean;
  created: number;
  score: number | null;
  metric: string;
  color: string;
};
const pageSize = 12;

export default function CheckpointsPage() {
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
  useEffect(() => setPage(0), [query, recipe, tag, scope, evaluated, order]);
  const dataset = (r: Checkpoint) => {
    if (!r.dataset) return "Unrecorded";
    if (r.kind === "adapter")
      return "Demonstrations · " + r.dataset.slice(0, 8);
    const v = versions?.versions.find((x) => x.id === r.dataset);
    return v ? v.name + " · v" + v.version : r.dataset;
  };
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
  if (order === "size") shown.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  if (order === "name") shown.sort((a, b) => name(a).localeCompare(name(b)));
  const pages = Math.max(1, Math.ceil(shown.length / pageSize)),
    pageIndex = Math.min(page, pages - 1);
  const selected = [...picked].filter((id) =>
    active.some((r) => r.id === id && r.kind === "adapter"),
  );
  const opened = records.find((r) => r.id === inspecting);
  const prediction = inferenceJob(records.find((r) => r.id === predicting));
  const recipes = [
    ...new Map(records.map((r) => [r.recipe, r.label])).entries(),
  ];
  const tags = [...new Set(records.flatMap((r) => r.card.tags))].sort();
  const tree: Row[] = scopeRows.map((r) => ({
    id: r.id,
    name: name(r),
    dataset: dataset(r),
    created: r.created_at,
    parent: r.base_model || "From scratch",
    parentId: r.parent_id,
    vla: r.kind !== "dynamics",
    edge: r.stage === "pretrain" || r.recipe?.endsWith(".pretrain") ? "pre-train" : "fine-tune",
    score: r.kind === "dynamics" ? r.metrics.validation_loss : r.metrics.token_accuracy,
    metric: r.kind === "dynamics" ? "validation_loss" : "token_accuracy",
    color: seriesColor(r.id, records),
  }));
  return (
    <div className="page ev-page">
      <PageHeader title="Checkpoints">
        <span className="label">
          {data ? active.length : "—"} saved · {data ? trash.length : "—"} in Trash
        </span>
        {selected.length >= 2 && selected.length <= 3 ? (
          <a
            className="btn"
            href={pageHref("compare", { runs: selected.join(",") })}
          >
            <Icon name="compare" size={14} />
            Compare {selected.length} selected
          </a>
        ) : (
          <button
            className="btn"
            disabled
            title="Select two or three OpenVLA adapters"
          >
            {data ? `Compare ${selected.length} selected` : "Compare checkpoints"}
          </button>
        )}
      </PageHeader>
      {error && <Banner tone="danger">{error}</Banner>}
      <section className="card ev-card" aria-label="Checkpoint list">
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
            Metrics compares dynamics runs with the same recipe and dataset version. Select two or three OpenVLA adapters to use Compare.
          </p>
        )}
        {!data && error ? null : data && !shown.length ? (
          <EmptyState
            icon="checkpoint"
            title={
              scope === "trash"
                ? "Trash is empty or filtered"
                : records.some((c) => !c.card.trashed) ? "No matching checkpoints" : "No saved checkpoints yet"
            }
            action={scope !== "trash" && !records.some((c) => !c.card.trashed) && <a className="btn primary" href={routeHref("jobs")}>Open Manage runs</a>}
          >
            Saved models appear here after an optimizer checkpoint is written.
          </EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="data-table ev-ck-table" aria-label="Checkpoint registry">
              <thead>
                <tr>
                  <th>
                    <span className="visually-hidden">Compare</span>
                  </th>
                  <th>Checkpoint</th>
                  <th>Dataset</th>
                  <th>Performance</th>
                  <th>Stored size</th>
                  <th>Saved</th>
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
                    const scoreKey =
                      r.kind === "foundation"
                        ? Object.keys(r.metrics).find(key => typeof r.metrics[key] === "number")
                        : r.kind === "adapter" ? "action_mae" : "validation_loss";
                    return (
                      <tr key={r.id} aria-selected={selected.includes(r.id)}>
                        <td className="ck-select">
                          {r.kind === "dynamics" ? (
                            <Icon name="curve" size={16} />
                          ) : (
                            <input
                              type="checkbox"
                              aria-label={"Select " + name(r)}
                              disabled={r.kind !== "adapter" || r.card.trashed}
                              title={r.card.trashed ? "Restore this checkpoint to compare it."
                                : r.kind === "foundation" ? "Foundation checkpoints are compared on Benchmarks." : undefined}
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
                          <button
                            className="text-btn"
                            onClick={() => inspect(r.id)}
                          >
                            {r.card.starred && <Icon name="star" size={12} />}{" "}
                            {name(r)}
                          </button>
                          <div className="label">
                            {r.card.tags.join(" · ") ||
                              (r.kind === "adapter"
                                ? "OpenVLA adapter"
                                : r.kind === "foundation" ? "Foundation checkpoint" : "Dynamics model")}
                          </div>
                          {r.kind === "dynamics" && !r.card.trashed && (
                            <div className="ck-actions">
                              <a className="text-btn" href={recordHref("training", { view: "metrics", job: r.id })}>
                                View in Metrics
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
                        <td className="ck-performance">
                          <span className="mono">
                            {scoreKey ? formatScore(scoreKey, r.metrics[scoreKey]) : "—"}
                          </span>
                          <div className="label">
                            {scoreKey ? metricLabel(scoreKey) : "No recorded metrics"} · {r.benchmarks.length}{" "}
                            benchmarks
                          </div>
                        </td>
                        <td
                          className="mono"
                          data-label="Stored size"
                          title={
                            r.bytes === null
                              ? "Some files are unavailable"
                              : r.bytes.toLocaleString() + " bytes"
                          }
                        >
                          {bytes(r.bytes)}
                        </td>
                        <td data-label="Saved">{timestamp(r.saved_at)}</td>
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
        {!!shown.length && (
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

type Tree = {
  node: {
    key: string;
    name: string;
    sub: string;
    score?: number | null;
    metric?: string;
    origin?: string;
    color: string;
    id?: string;
  };
  edge?: string;
  children: Tree[];
};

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
            {formatScore(n.metric, n.score)}
            <span className="label" style={{ paddingLeft: 6 }}>
              {metricLabel(n.metric)}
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
