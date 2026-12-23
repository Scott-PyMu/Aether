/**
 * 右侧「节点设置」：所有规划器可生成的配置都有对应可视化表单。
 * 不出现 JSON / 表达式 / 协议字段；条件、字段、定时均使用业务名称与自然语言摘要。
 */
import { useMemo, useState } from "react";

import { formatLocalDateTime, describeCron, nextCronRuns, presetToCron, validateCron, describeWeekday } from "./cron";
import { t } from "../i18n";
import {
  OPERATOR_LABELS,
  describeConditionBranch,
  describeConditionGroup,
  describeConditionLeaf,
  emptyConditionGroup,
  emptyLeaf,
  findEdge,
  findNode,
  graphId,
  humanFieldType,
  humanNodeType,
  incomingEdgeOptions,
  nodeIncomingEdges,
  operatorNeedsValue,
  operatorsForFieldType,
  outPortsForNode,
  portLabel,
  validateGraph,
  visibleUpstreamFields,
  type ApprovalNode,
  type BotNode,
  type ConditionGroup,
  type ConditionItem,
  type ConditionNode,
  type ConditionOperator,
  type FieldType,
  type GraphEdge,
  type GraphIssue,
  type GraphNode,
  type JoinNode,
  type LoopNode,
  type OutputField,
  type OutputNode,
  type TriggerConfig,
  type TriggerNode,
  type WorkflowGraph,
} from "./graph";
import { WfIcon } from "./icons";

export interface InspectorBotOption {
  id: string;
  name: string;
  available: boolean;
  authorized: boolean;
  description?: string;
}

export interface NodeInspectorProps {
  graph: WorkflowGraph;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  bots: InspectorBotOption[];
  issues: GraphIssue[];
  onChangeNode: (node: GraphNode) => void;
  onChangeEdge: (edge: GraphEdge) => void;
  onDeleteNode: (nodeId: string) => void;
  onDeleteEdge: (edgeId: string) => void;
  onSelectNode: (nodeId: string) => void;
  onAuthorizeBot: (nodeId: string, botId: string) => void;
  onCreatePlaceholderBot: (nodeId: string) => void;
  onAddBotToLoop: (loopId: string, botId: string | null) => void;
  readOnly?: boolean;
}

function fieldIdFor(label: string): string {
  return `${label}-${graphId("f")}`;
}

function ConditionGroupEditor({
  group,
  onChange,
  fieldOptions,
  depth = 0,
  graph,
}: {
  group: ConditionGroup;
  onChange: (group: ConditionGroup) => void;
  fieldOptions: Array<{ node: BotNode; field: OutputField }>;
  depth?: number;
  graph: WorkflowGraph;
}) {
  const updateItem = (itemId: string, next: ConditionItem) => {
    onChange({
      ...group,
      items: group.items.map((item) => (item.id === itemId ? next : item)),
    });
  };
  const removeItem = (itemId: string) => {
    onChange({ ...group, items: group.items.filter((item) => item.id !== itemId) });
  };
  return (
    <div className={`wf-condition-group${depth > 0 ? " is-nested" : ""}`}>
      <div className="wf-condition-group-head">
        <span className="wf-segment" role="group" aria-label={t("wf.inspector.combinator")}>
          <button
            type="button"
            className={group.combinator === "all" ? "is-active" : ""}
            aria-pressed={group.combinator === "all"}
            onClick={() => onChange({ ...group, combinator: "all" })}
          >
            {t("wf.condition.all")}
          </button>
          <button
            type="button"
            className={group.combinator === "any" ? "is-active" : ""}
            aria-pressed={group.combinator === "any"}
            onClick={() => onChange({ ...group, combinator: "any" })}
          >
            {t("wf.condition.any")}
          </button>
        </span>
        <span className="wf-condition-summary">{describeConditionGroup(graph, group)}</span>
      </div>
      {group.items.length === 0 ? (
        <p className="wf-muted">{t("wf.condition.empty")}</p>
      ) : null}
      {group.items.map((item) => {
        if (item.kind === "group") {
          return (
            <div className="wf-condition-item" key={item.id}>
              <ConditionGroupEditor
                group={item}
                graph={graph}
                fieldOptions={fieldOptions}
                depth={depth + 1}
                onChange={(next) => updateItem(item.id, next)}
              />
              <button type="button" className="wf-link-btn is-danger" onClick={() => removeItem(item.id)}>
                {t("wf.action.remove_group")}
              </button>
            </div>
          );
        }
        const leaf = item;
        const selectedOption =
          leaf.field === null
            ? null
            : fieldOptions.find(
                (option) =>
                  option.node.id === leaf.field?.node_id && option.field.id === leaf.field?.field_id,
              ) ?? null;
        const fieldType: FieldType = selectedOption?.field.type ?? "text";
        const operators = operatorsForFieldType(fieldType);
        return (
          <div className="wf-condition-leaf" key={leaf.id}>
            <div className="wf-form-row">
              <label className="wf-field wf-field--grow">
                <span>{t("wf.inspector.field")}</span>
                <select
                  aria-label={t("wf.inspector.field")}
                  value={leaf.field ? `${leaf.field.node_id}::${leaf.field.field_id}` : ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (!value) {
                      updateItem(leaf.id, { ...leaf, field: null });
                      return;
                    }
                    const [nodeId, fieldId] = value.split("::");
                    const nextOption = fieldOptions.find(
                      (option) => option.node.id === nodeId && option.field.id === fieldId,
                    );
                    const nextOperators = operatorsForFieldType(nextOption?.field.type ?? "text");
                    const nextOperator = nextOperators.includes(leaf.operator)
                      ? leaf.operator
                      : nextOperators[0]!;
                    updateItem(leaf.id, {
                      ...leaf,
                      field: { node_id: nodeId ?? "", field_id: fieldId ?? "" },
                      operator: nextOperator,
                      value: "",
                    });
                  }}
                >
                  <option value="">{t("wf.condition.select_field")}</option>
                  {fieldOptions.length === 0 ? (
                    <option value="" disabled>
                      {t("wf.condition.no_upstream_fields")}
                    </option>
                  ) : null}
                  {fieldOptions.map((option) => (
                    <option
                      key={`${option.node.id}::${option.field.id}`}
                      value={`${option.node.id}::${option.field.id}`}
                    >
                      {option.node.title} · {option.field.name}{t("wf.node_inspector.i18n.1")}{humanFieldType(option.field.type)}{t("wf.node_inspector.i18n.2")}
                    </option>
                  ))}
                </select>
              </label>
              <label className="wf-field">
                <span>{t("wf.inspector.operator")}</span>
                <select
                  aria-label={t("wf.inspector.operator")}
                  value={leaf.operator}
                  onChange={(event) =>
                    updateItem(leaf.id, {
                      ...leaf,
                      operator: event.target.value as ConditionOperator,
                    })
                  }
                >
                  {operators.map((operator) => (
                    <option key={operator} value={operator}>
                      {OPERATOR_LABELS[operator]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="wf-form-row">
              {operatorNeedsValue(leaf.operator) &&
              leaf.operator !== "is_true" &&
              leaf.operator !== "is_false" ? (
                <label className="wf-field wf-field--grow">
                  <span>{t("wf.inspector.value")}</span>
                  {fieldType === "boolean" ? (
                    <select
                      aria-label={t("wf.inspector.value")}
                      value={leaf.value}
                      onChange={(event) => updateItem(leaf.id, { ...leaf, value: event.target.value })}
                    >
                      <option value="">{t("wf.condition.select_value")}</option>
                      <option value={t("wf.node_inspector.i18n.3")}>{t("wf.common.yes")}</option>
                      <option value={t("wf.node_inspector.i18n.4")}>{t("wf.common.no")}</option>
                    </select>
                  ) : (
                    <input
                      type={fieldType === "number" ? "number" : "text"}
                      aria-label={t("wf.inspector.value")}
                      value={leaf.value}
                      placeholder={t("wf.condition.value_placeholder")}
                      onChange={(event) => updateItem(leaf.id, { ...leaf, value: event.target.value })}
                    />
                  )}
                </label>
              ) : (
                <span className="wf-condition-preview">{describeConditionLeaf(graph, leaf)}</span>
              )}
              <button
                type="button"
                className="wf-icon-btn is-danger"
                aria-label={t("wf.action.remove_condition")}
                onClick={() => removeItem(leaf.id)}
              >
                <WfIcon name="trash" size={14} />
              </button>
            </div>
          </div>
        );
      })}
      <div className="wf-inline-actions">
        <button
          type="button"
          className="wf-ghost-btn"
          onClick={() => onChange({ ...group, items: [...group.items, emptyLeaf()] })}
        >
          <WfIcon name="plus" size={13} />
          {t("wf.condition.add_condition")}
        </button>
        {depth < 3 ? (
          <button
            type="button"
            className="wf-ghost-btn"
            onClick={() =>
              onChange({ ...group, items: [...group.items, emptyConditionGroup("any")] })
            }
          >
            <WfIcon name="plus" size={13} />
            {t("wf.condition.add_group")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function IssueList({ issues, onSelectNode }: { issues: GraphIssue[]; onSelectNode: (id: string) => void }) {
  if (issues.length === 0) {
    return null;
  }
  return (
    <ul className="wf-issue-list" role="list">
      {issues.slice(0, 4).map((issue) => (
        <li key={issue.id} className={`wf-issue is-${issue.severity}`}>
          <WfIcon name={issue.severity === "error" ? "error" : "warning"} size={14} />
          <span>
            {issue.message}
            {issue.fix ? <em> · {issue.fix}</em> : null}
          </span>
          {issue.node_id ? (
            <button type="button" className="wf-link-btn" onClick={() => onSelectNode(issue.node_id!)}>
              {t("wf.action.locate")}
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function BotInspector({
  node,
  graph,
  bots,
  readOnly,
  onChange,
  onAuthorizeBot,
  onCreatePlaceholderBot,
}: {
  node: BotNode;
  graph: WorkflowGraph;
  bots: InspectorBotOption[];
  readOnly: boolean;
  onChange: (node: BotNode) => void;
  onAuthorizeBot: (nodeId: string, botId: string) => void;
  onCreatePlaceholderBot: (nodeId: string) => void;
}) {
  const activeBot = node.bot_id ? bots.find((bot) => bot.id === node.bot_id) : null;
  const needsAuth = activeBot ? !activeBot.authorized : false;
  const updateField = (fieldId: string, patch: Partial<OutputField>) => {
    onChange({
      ...node,
      fields: node.fields.map((field) => (field.id === fieldId ? { ...field, ...patch } : field)),
    });
  };
  return (
    <div className="wf-form-stack">
      {node.placeholder || !node.bot_id ? (
        <section className="wf-inspector-card is-warning">
          <h4>{node.suggested ? t("wf.inspector.placeholder_bot") : t("wf.inspector.unbound_bot")}</h4>
          {node.suggested ? (
            <dl className="wf-meta-list">
              <div>
                <dt>{t("wf.inspector.suggested_name")}</dt>
                <dd>{node.suggested.name}</dd>
              </div>
              <div>
                <dt>{t("wf.inspector.suggested_persona")}</dt>
                <dd>{node.suggested.persona || "—"}</dd>
              </div>
              <div>
                <dt>{t("wf.inspector.suggested_tools")}</dt>
                <dd>{node.suggested.tools.join(t("wf.node_inspector.i18n.5")) || t("wf.inspector.none")}</dd>
              </div>
            </dl>
          ) : null}
          <div className="wf-inline-actions">
            <button
              type="button"
              className="wf-primary-btn"
              disabled={readOnly}
              onClick={() => onCreatePlaceholderBot(node.id)}
            >
              {t("wf.action.new_bot")}
            </button>
            <label className="wf-field wf-field--inline">
              <span>{t("wf.action.bind_existing_bot")}</span>
              <select
                value=""
                disabled={readOnly}
                aria-label={t("wf.action.bind_existing_bot")}
                onChange={(event) => {
                  const bot = bots.find((item) => item.id === event.target.value);
                  if (!bot) {
                    return;
                  }
                  onChange({
                    ...node,
                    bot_id: bot.id,
                    bot_name: bot.name,
                    title: node.title || bot.name,
                    placeholder: false,
                    allow_workflow: bot.authorized,
                    suggested: undefined,
                  });
                }}
              >
                <option value="">{t("wf.action.select_bot")}</option>
                {bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                    {bot.authorized ? "" : t("wf.node_inspector.i18n.6", { p0: (t("wf.inspector.needs_auth_short")) })}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </section>
      ) : (
        <section className="wf-inspector-card">
          <div className="wf-inspector-bot-head">
            <span className="wf-inspector-bot-avatar" aria-hidden="true">
              <WfIcon name="bot" size={16} />
            </span>
            <div>
              <strong>{node.bot_name || activeBot?.name || node.title}</strong>
              <p className="wf-muted">{activeBot?.description || t("wf.inspector.bound_bot")}</p>
            </div>
          </div>
          {needsAuth ? (
            <div className="wf-inline-alert">
              <WfIcon name="warning" size={15} />
              <span>{t("wf.inspector.auth_required")}</span>
              <button
                type="button"
                className="wf-primary-btn"
                disabled={readOnly}
                data-testid="wf-authorize-bot"
                onClick={() => onAuthorizeBot(node.id, node.bot_id!)}
              >
                {t("wf.action.allow_workflow_call")}
              </button>
            </div>
          ) : null}
          {activeBot && !activeBot.available ? (
            <p className="wf-inline-alert is-warning">{t("wf.inspector.bot_unavailable")}</p>
          ) : null}
          <label className="wf-field">
            <span>{t("wf.inspector.use_other_bot")}</span>
            <select
              value={node.bot_id}
              disabled={readOnly}
              onChange={(event) => {
                const bot = bots.find((item) => item.id === event.target.value);
                if (!bot) {
                  return;
                }
                onChange({
                  ...node,
                  bot_id: bot.id,
                  bot_name: bot.name,
                  placeholder: false,
                  allow_workflow: bot.authorized,
                });
              }}
            >
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
        </section>
      )}

      <section className="wf-inspector-section">
        <h4>{t("wf.inspector.run_overrides")}</h4>
        <p className="wf-muted">{t("wf.inspector.run_overrides_hint")}</p>
        <label className="wf-field">
          <span>{t("wf.inspector.prompt_override")}</span>
          <textarea
            rows={3}
            value={node.overrides.prompt}
            disabled={readOnly}
            placeholder={t("wf.inspector.prompt_override_placeholder")}
            onChange={(event) =>
              onChange({
                ...node,
                overrides: { ...node.overrides, prompt: event.target.value },
              })
            }
          />
        </label>
        <div className="wf-form-row">
          <label className="wf-field wf-field--grow">
            <span>{t("wf.inspector.model_override")}</span>
            <input
              type="text"
              value={node.overrides.model}
              disabled={readOnly}
              placeholder={t("wf.inspector.model_override_placeholder")}
              onChange={(event) =>
                onChange({
                  ...node,
                  overrides: { ...node.overrides, model: event.target.value },
                })
              }
            />
          </label>
          <label className="wf-field">
            <span>{t("wf.inspector.timeout_seconds")}</span>
            <input
              type="number"
              min={1}
              value={node.overrides.timeout_ms === null ? "" : Math.round(node.overrides.timeout_ms / 1000)}
              disabled={readOnly}
              placeholder={t("wf.inspector.default")}
              onChange={(event) => {
                const raw = event.target.value.trim();
                onChange({
                  ...node,
                  overrides: {
                    ...node.overrides,
                    timeout_ms: raw ? Math.max(1, Number(raw)) * 1000 : null,
                  },
                });
              }}
            />
          </label>
        </div>
        <div className="wf-form-row">
          <label className="wf-field">
            <span>{t("wf.inspector.retry_count")}</span>
            <input
              type="number"
              min={0}
              max={10}
              value={node.retry.max_retries}
              disabled={readOnly}
              onChange={(event) =>
                onChange({
                  ...node,
                  retry: {
                    ...node.retry,
                    max_retries: Math.max(0, Math.trunc(Number(event.target.value) || 0)),
                  },
                })
              }
            />
          </label>
          <label className="wf-field">
            <span>{t("wf.inspector.retry_interval_ms")}</span>
            <input
              type="number"
              min={100}
              step={500}
              value={node.retry.interval_ms}
              disabled={readOnly}
              onChange={(event) =>
                onChange({
                  ...node,
                  retry: {
                    ...node.retry,
                    interval_ms: Math.max(0, Math.trunc(Number(event.target.value) || 0)),
                  },
                })
              }
            />
          </label>
        </div>
      </section>

      <section className="wf-inspector-section">
        <div className="wf-section-head">
          <h4>{t("wf.inspector.output_fields")}</h4>
          <button
            type="button"
            className="wf-ghost-btn"
            disabled={readOnly}
            onClick={() =>
              onChange({
                ...node,
                fields: [
                  ...node.fields,
                  {
                    id: fieldIdFor("field"),
                    name: "",
                    type: "text",
                    description: "",
                  },
                ],
              })
            }
          >
            <WfIcon name="plus" size={13} />
            {t("wf.action.add_field")}
          </button>
        </div>
        <p className="wf-muted">{t("wf.inspector.output_fields_hint")}</p>
        {node.fields.length === 0 ? <p className="wf-muted">{t("wf.inspector.no_fields")}</p> : null}
        {node.fields.map((field) => (
          <div className="wf-field-row" key={field.id}>
            <input
              type="text"
              aria-label={t("wf.inspector.field_name")}
              value={field.name}
              placeholder={t("wf.inspector.field_name_placeholder")}
              disabled={readOnly}
              onChange={(event) => updateField(field.id, { name: event.target.value })}
            />
            <select
              aria-label={t("wf.inspector.field_type")}
              value={field.type}
              disabled={readOnly}
              onChange={(event) =>
                updateField(field.id, { type: event.target.value as FieldType })
              }
            >
              {(["text", "number", "boolean", "list"] as FieldType[]).map((type) => (
                <option key={type} value={type}>
                  {humanFieldType(type)}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label={t("wf.inspector.field_description")}
              value={field.description}
              placeholder={t("wf.inspector.field_description")}
              disabled={readOnly}
              onChange={(event) => updateField(field.id, { description: event.target.value })}
            />
            <button
              type="button"
              className="wf-icon-btn is-danger"
              aria-label={t("wf.action.delete_field")}
              disabled={readOnly}
              onClick={() =>
                onChange({ ...node, fields: node.fields.filter((item) => item.id !== field.id) })
              }
            >
              <WfIcon name="trash" size={14} />
            </button>
          </div>
        ))}
      </section>

      <section className="wf-inspector-section">
        <div className="wf-section-head">
          <h4>{t("wf.inspector.file_outputs")}</h4>
          <button
            type="button"
            className="wf-ghost-btn"
            disabled={readOnly}
            onClick={() => onChange({ ...node, files: [...node.files, ""] })}
          >
            <WfIcon name="plus" size={13} />
            {t("wf.action.add_file")}
          </button>
        </div>
        <p className="wf-muted">{t("wf.inspector.file_outputs_hint")}</p>
        {node.files.map((file, index) => (
          <div className="wf-field-row" key={`${index}-${file}`}>
            <input
              type="text"
              aria-label={t("wf.inspector.file_name")}
              value={file}
              placeholder={t("wf.inspector.file_name_placeholder")}
              disabled={readOnly}
              onChange={(event) =>
                onChange({
                  ...node,
                  files: node.files.map((item, current) =>
                    current === index ? event.target.value : item,
                  ),
                })
              }
            />
            <button
              type="button"
              className="wf-icon-btn is-danger"
              aria-label={t("wf.action.delete_file")}
              disabled={readOnly}
              onClick={() =>
                onChange({ ...node, files: node.files.filter((_, current) => current !== index) })
              }
            >
              <WfIcon name="trash" size={14} />
            </button>
          </div>
        ))}
      </section>
      <p className="wf-muted wf-small">{t("wf.inspector.bot_body_hint")}</p>
      <span className="wf-visually-hidden">{graph.nodes.length}</span>
    </div>
  );
}

function ScheduleEditor({
  trigger,
  onChange,
}: {
  trigger: Extract<TriggerConfig, { kind: "schedule" }>;
  onChange: (trigger: TriggerConfig) => void;
}) {
  const [presetKind, setPresetKind] = useState<"minutes" | "hours" | "daily" | "weekly">("weekly");
  const [interval, setIntervalValue] = useState(15);
  const [hour, setHour] = useState(9);
  const [minute, setMinute] = useState(0);
  const [weekdays, setWeekdays] = useState<number[]>([1]);
  const validation = useMemo(() => validateCron(trigger.expression), [trigger.expression]);
  const previews = useMemo(
    () => (validation.valid ? nextCronRuns(trigger.expression, Date.now(), 3) : []),
    [trigger.expression, validation.valid],
  );
  const applyPreset = (next?: Partial<{ kind: typeof presetKind; interval: number; hour: number; minute: number; weekdays: number[] }>) => {
    const kind = next?.kind ?? presetKind;
    const nextInterval = next?.interval ?? interval;
    const nextHour = next?.hour ?? hour;
    const nextMinute = next?.minute ?? minute;
    const nextWeekdays = next?.weekdays ?? weekdays;
    setPresetKind(kind);
    setIntervalValue(nextInterval);
    setHour(nextHour);
    setMinute(nextMinute);
    setWeekdays(nextWeekdays);
    const result = presetToCron({
      kind,
      interval: nextInterval,
      hour: nextHour,
      minute: nextMinute,
      weekdays: nextWeekdays,
    });
    if (result.ok && result.expression) {
      onChange({
        ...trigger,
        expression: result.expression,
        preset_label: describeCron(result.expression),
      });
    }
  };
  return (
    <div className="wf-form-stack">
      <fieldset className="wf-fieldset">
        <legend>{t("wf.trigger.preset")}</legend>
        <div className="wf-tab-row" role="tablist" aria-label={t("wf.trigger.preset")}>
          {(
            [
              ["weekly", "wf.trigger.preset_weekly"],
              ["daily", "wf.trigger.preset_daily"],
              ["hours", "wf.trigger.preset_hours"],
              ["minutes", "wf.trigger.preset_minutes"],
            ] as Array<[typeof presetKind, string]>
          ).map(([kind, key]) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={presetKind === kind}
              className={`wf-tab${presetKind === kind ? " is-active" : ""}`}
              onClick={() => applyPreset({ kind })}
            >
              {t(key)}
            </button>
          ))}
        </div>
        {presetKind === "minutes" || presetKind === "hours" ? (
          <label className="wf-field">
            <span>{presetKind === "minutes" ? t("wf.trigger.every_minutes") : t("wf.trigger.every_hours")}</span>
            <input
              type="number"
              min={1}
              max={presetKind === "minutes" ? 59 : 23}
              value={interval}
              onChange={(event) => applyPreset({ interval: Number(event.target.value) || 1 })}
            />
          </label>
        ) : null}
        {presetKind === "daily" || presetKind === "weekly" ? (
          <div className="wf-form-row">
            <label className="wf-field">
              <span>{t("wf.trigger.hour")}</span>
              <input
                type="number"
                min={0}
                max={23}
                value={hour}
                onChange={(event) => applyPreset({ hour: Number(event.target.value) || 0 })}
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.trigger.minute")}</span>
              <input
                type="number"
                min={0}
                max={59}
                value={minute}
                onChange={(event) => applyPreset({ minute: Number(event.target.value) || 0 })}
              />
            </label>
          </div>
        ) : null}
        {presetKind === "weekly" ? (
          <div className="wf-weekday-row" role="group" aria-label={t("wf.trigger.weekdays")}>
            {[1, 2, 3, 4, 5, 6, 0].map((day) => {
              const active = weekdays.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  className={`wf-day-chip${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => {
                    const next = active
                      ? weekdays.filter((item) => item !== day)
                      : [...weekdays, day];
                    applyPreset({ weekdays: next });
                  }}
                >
                  {describeWeekday(day)}
                </button>
              );
            })}
          </div>
        ) : null}
        <p className="wf-muted wf-small">{t("wf.trigger.preset_expressiveness")}</p>
      </fieldset>
      <label className="wf-field">
        <span>{t("wf.trigger.advanced_cron")}</span>
        <input
          type="text"
          className="wf-mono"
          value={trigger.expression}
          aria-invalid={!validation.valid}
          aria-describedby="wf-cron-help"
          onChange={(event) => onChange({ ...trigger, expression: event.target.value })}
        />
      </label>
      <p id="wf-cron-help" className={`wf-small ${validation.valid ? "wf-muted" : "wf-error-text"}`}>
        {validation.valid
          ? `${describeCron(trigger.expression)} · ${t("wf.trigger.local_timezone")}`
          : validation.error}
      </p>
      {previews.length > 0 ? (
        <div className="wf-cron-preview">
          <span>{t("wf.trigger.next_runs")}</span>
          <ul>
            {previews.map((ms) => (
              <li key={ms}>{formatLocalDateTime(ms)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <label className="wf-check">
        <input
          type="checkbox"
          checked={trigger.follow_source_workspace === true}
          onChange={(event) =>
            onChange({ ...trigger, follow_source_workspace: event.target.checked })
          }
        />
        <span>{t("wf.trigger.follow_source_workspace")}</span>
      </label>
    </div>
  );
}

function TriggerInspector({
  node,
  onChange,
  readOnly,
}: {
  node: TriggerNode;
  onChange: (node: TriggerNode) => void;
  readOnly: boolean;
}) {
  const setConfig = (trigger: TriggerConfig) => {
    onChange({
      ...node,
      title:
        trigger.kind === "schedule"
          ? t("wf.trigger.schedule")
          : trigger.kind === "task"
            ? t("wf.trigger.task")
            : trigger.kind === "event"
              ? t("wf.trigger.event")
              : t("wf.trigger.pending"),
      trigger,
    });
  };
  const eventTrigger = node.trigger.kind === "event" ? node.trigger : null;
  return (
    <div className="wf-form-stack">
      <label className="wf-field">
        <span>{t("wf.trigger.kind")}</span>
        <select
          value={node.trigger.kind}
          disabled={readOnly}
          onChange={(event) => {
            const kind = event.target.value;
            if (kind === "schedule") {
              setConfig({ kind: "schedule", expression: "0 9 * * 1" });
            } else if (kind === "task") {
              setConfig({ kind: "task", entry_label: "" });
            } else if (kind === "event") {
              setConfig({ kind: "event", event_kind: "session_user_message" });
            } else {
              setConfig({ kind: "pending" });
            }
          }}
        >
          <option value="pending">{t("wf.trigger.pending")}</option>
          <option value="schedule">{t("wf.trigger.schedule")}</option>
          <option value="task">{t("wf.trigger.task")}</option>
          <option value="event">{t("wf.trigger.event")}</option>
        </select>
      </label>
      {node.trigger.kind === "pending" ? (
        <p className="wf-inline-alert is-warning">
          <WfIcon name="warning" size={15} />
          {t("wf.trigger.pending_hint")}
        </p>
      ) : null}
      {node.trigger.kind === "schedule" ? (
        <ScheduleEditor trigger={node.trigger} onChange={setConfig} />
      ) : null}
      {node.trigger.kind === "task" ? (
        <>
          <label className="wf-field">
            <span>{t("wf.trigger.task_entry")}</span>
            <input
              type="text"
              value={node.trigger.entry_label}
              disabled={readOnly}
              placeholder={t("wf.trigger.task_entry_placeholder")}
              onChange={(event) =>
                setConfig({ ...node.trigger, kind: "task", entry_label: event.target.value })
              }
            />
          </label>
          <label className="wf-check">
            <input
              type="checkbox"
              checked={node.trigger.follow_source_workspace === true}
              onChange={(event) =>
                setConfig({
                  ...node.trigger,
                  kind: "task",
                  entry_label: node.trigger.kind === "task" ? node.trigger.entry_label : "",
                  follow_source_workspace: event.target.checked,
                })
              }
            />
            <span>{t("wf.trigger.follow_source_workspace")}</span>
          </label>
        </>
      ) : null}
      {eventTrigger ? (
        <>
          <label className="wf-field">
            <span>{t("wf.trigger.event_kind")}</span>
            <select
              value={eventTrigger.event_kind}
              disabled={readOnly}
              onChange={(event) =>
                setConfig({
                  ...eventTrigger,
                  event_kind: event.target.value as typeof eventTrigger.event_kind,
                })
              }
            >
              <option value="session_user_message">{t("wf.event.session_user_message")}</option>
              <option value="assistant_turn_end">{t("wf.event.assistant_turn_end")}</option>
              <option value="task_status_changed">{t("wf.event.task_status_changed")}</option>
              <option value="workflow_run_completed">{t("wf.event.workflow_run_completed")}</option>
            </select>
          </label>
          <label className="wf-field">
            <span>{t("wf.trigger.event_source")}</span>
            <input
              type="text"
              value={eventTrigger.source_id ?? ""}
              disabled={readOnly}
              placeholder={t("wf.trigger.event_source_placeholder")}
              onChange={(event) => setConfig({ ...eventTrigger, source_id: event.target.value })}
            />
          </label>
          <div className="wf-form-row">
            <label className="wf-field wf-field--grow">
              <span>{t("wf.trigger.event_filter_field")}</span>
              <input
                type="text"
                value={eventTrigger.filter?.field ?? ""}
                disabled={readOnly}
                placeholder={t("wf.trigger.event_filter_field_placeholder")}
                onChange={(event) =>
                  setConfig({
                    ...eventTrigger,
                    filter: {
                      field: event.target.value,
                      operator: eventTrigger.filter?.operator ?? "eq",
                      value: eventTrigger.filter?.value ?? "",
                    },
                  })
                }
              />
            </label>
            <label className="wf-field">
              <span>{t("wf.trigger.event_filter_value")}</span>
              <input
                type="text"
                value={eventTrigger.filter?.value ?? ""}
                disabled={readOnly}
                onChange={(event) =>
                  setConfig({
                    ...eventTrigger,
                    filter: {
                      field: eventTrigger.filter?.field ?? "",
                      operator: eventTrigger.filter?.operator ?? "eq",
                      value: event.target.value,
                    },
                  })
                }
              />
            </label>
          </div>
          <label className="wf-check">
            <input
              type="checkbox"
              checked={eventTrigger.follow_source_workspace === true}
              onChange={(event) =>
                setConfig({ ...eventTrigger, follow_source_workspace: event.target.checked })
              }
            />
            <span>{t("wf.trigger.follow_source_workspace")}</span>
          </label>
        </>
      ) : null}
    </div>
  );
}

function ConditionInspector({
  node,
  graph,
  onChange,
  readOnly,
}: {
  node: ConditionNode;
  graph: WorkflowGraph;
  onChange: (node: ConditionNode) => void;
  readOnly: boolean;
}) {
  const fieldOptions = visibleUpstreamFields(graph, node.id);
  return (
    <div className="wf-form-stack">
      <p className="wf-muted">{t("wf.inspector.condition_hint")}</p>
      {node.branches.map((branch, index) => (
        <section className="wf-inspector-card" key={branch.id}>
          <div className="wf-section-head">
            <span className="wf-branch-order">{index + 1}</span>
            <input
              type="text"
              aria-label={t("wf.inspector.branch_label")}
              value={branch.label}
              disabled={readOnly}
              onChange={(event) =>
                onChange({
                  ...node,
                  branches: node.branches.map((item) =>
                    item.id === branch.id ? { ...item, label: event.target.value } : item,
                  ),
                })
              }
            />
            <button
              type="button"
              className="wf-icon-btn is-danger"
              aria-label={t("wf.action.remove_branch")}
              disabled={readOnly || node.branches.length <= 1}
              onClick={() =>
                onChange({
                  ...node,
                  branches: node.branches.filter((item) => item.id !== branch.id),
                })
              }
            >
              <WfIcon name="trash" size={14} />
            </button>
          </div>
          <p className="wf-condition-sentence">{describeConditionBranch(graph, branch)}</p>
          <ConditionGroupEditor
            group={branch.condition}
            graph={graph}
            fieldOptions={fieldOptions}
            onChange={(condition) =>
              onChange({
                ...node,
                branches: node.branches.map((item) =>
                  item.id === branch.id ? { ...item, condition } : item,
                ),
              })
            }
          />
        </section>
      ))}
      <div className="wf-inline-actions">
        <button
          type="button"
          className="wf-ghost-btn"
          disabled={readOnly}
          onClick={() =>
            onChange({
              ...node,
              branches: [
                ...node.branches,
                {
                  id: graphId("branch"),
                  label: t("wf.condition.new_branch"),
                  condition: emptyConditionGroup("all"),
                },
              ],
            })
          }
        >
          <WfIcon name="plus" size={13} />
          {t("wf.action.add_branch")}
        </button>
      </div>
      <p className="wf-muted wf-small">{t("wf.inspector.condition_else_hint")}</p>
      <span className="wf-visually-hidden">{portLabel(node, "else")}</span>
    </div>
  );
}

function LoopInspector({
  node,
  graph,
  bots,
  onChange,
  onAddBotToLoop,
  readOnly,
}: {
  node: LoopNode;
  graph: WorkflowGraph;
  bots: InspectorBotOption[];
  onChange: (node: LoopNode) => void;
  onAddBotToLoop: (loopId: string, botId: string | null) => void;
  readOnly: boolean;
}) {
  const upstream = visibleUpstreamFields(graph, node.id);
  const bodyFields = node.body.nodes.flatMap((inner) =>
    inner.type === "bot" ? inner.fields.map((field) => ({ node: inner, field })) : [],
  );
  const fieldOptions = [...upstream, ...bodyFields];
  const [botChoice, setBotChoice] = useState("");
  return (
    <div className="wf-form-stack">
      <div className="wf-form-row">
        <label className="wf-field">
          <span>{t("wf.inspector.max_iterations")}</span>
          <input
            type="number"
            min={1}
            max={50}
            value={node.max_iterations}
            disabled={readOnly}
            onChange={(event) =>
              onChange({
                ...node,
                max_iterations: Math.max(1, Math.min(50, Math.trunc(Number(event.target.value) || 1))),
              })
            }
          />
        </label>
      </div>
      <section className="wf-inspector-section">
        <h4>{t("wf.inspector.loop_exit_condition")}</h4>
        <p className="wf-muted">{t("wf.inspector.loop_exit_hint")}</p>
        <ConditionGroupEditor
          group={node.exit_condition}
          graph={graph}
          fieldOptions={fieldOptions}
          onChange={(exit_condition) => onChange({ ...node, exit_condition })}
        />
      </section>
      <section className="wf-inspector-section">
        <h4>{t("wf.inspector.loop_body")}</h4>
        <p className="wf-muted">{t("wf.inspector.loop_body_hint")}</p>
        {node.body.nodes.length > 0 ? (
          <ul className="wf-body-list">
            {node.body.nodes.map((inner) => (
              <li key={inner.id}>
                <WfIcon name="bot" size={14} />
                {inner.title}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="wf-inline-actions">
          <select
            aria-label={t("wf.action.add_bot_to_loop")}
            value={botChoice}
            disabled={readOnly}
            onChange={(event) => setBotChoice(event.target.value)}
          >
            <option value="">{t("wf.inspector.choose_bot")}</option>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="wf-ghost-btn"
            disabled={readOnly || !botChoice}
            onClick={() => {
              if (botChoice) {
                onAddBotToLoop(node.id, botChoice);
                setBotChoice("");
              }
            }}
          >
            <WfIcon name="plus" size={13} />
            {t("wf.action.add_to_loop")}
          </button>
          <button
            type="button"
            className="wf-ghost-btn"
            disabled={readOnly}
            onClick={() => onAddBotToLoop(node.id, null)}
          >
            {t("wf.action.new_bot_in_loop")}
          </button>
        </div>
      </section>
    </div>
  );
}

function ApprovalInspector({
  node,
  graph,
  onChange,
  readOnly,
}: {
  node: ApprovalNode;
  graph: WorkflowGraph;
  onChange: (node: ApprovalNode) => void;
  readOnly: boolean;
}) {
  const botTargets = graph.nodes.filter((item): item is BotNode => item.type === "bot");
  return (
    <div className="wf-form-stack">
      <p className="wf-muted">{t("wf.inspector.approval_hint")}</p>
      <label className="wf-field">
        <span>{t("wf.inspector.max_rework")}</span>
        <input
          type="number"
          min={1}
          max={20}
          value={node.max_rework}
          disabled={readOnly}
          onChange={(event) =>
            onChange({
              ...node,
              max_rework: Math.max(1, Math.min(20, Math.trunc(Number(event.target.value) || 1))),
            })
          }
        />
      </label>
      <label className="wf-check">
        <input
          type="checkbox"
          checked={node.timeout_minutes !== null}
          disabled={readOnly}
          onChange={(event) =>
            onChange({ ...node, timeout_minutes: event.target.checked ? 60 : null })
          }
        />
        <span>{t("wf.inspector.approval_timeout_toggle")}</span>
      </label>
      {node.timeout_minutes !== null ? (
        <>
          <div className="wf-form-row">
            <label className="wf-field">
              <span>{t("wf.inspector.approval_timeout_minutes")}</span>
              <input
                type="number"
                min={1}
                value={node.timeout_minutes}
                disabled={readOnly}
                onChange={(event) =>
                  onChange({ ...node, timeout_minutes: Math.max(1, Number(event.target.value) || 1) })
                }
              />
            </label>
            <label className="wf-field wf-field--grow">
              <span>{t("wf.inspector.approval_timeout_action")}</span>
              <select
                value={node.timeout_action}
                disabled={readOnly}
                onChange={(event) =>
                  onChange({
                    ...node,
                    timeout_action: event.target.value as ApprovalNode["timeout_action"],
                  })
                }
              >
                <option value="terminate">{t("wf.approval.timeout_terminate")}</option>
                <option value="rework">{t("wf.approval.timeout_rework")}</option>
                <option value="fail">{t("wf.approval.timeout_fail")}</option>
              </select>
            </label>
          </div>
          {node.timeout_action === "rework" ? (
            <>
              <label className="wf-field">
                <span>{t("wf.inspector.approval_timeout_target")}</span>
                <select
                  value={node.timeout_target_node_id ?? ""}
                  disabled={readOnly}
                  onChange={(event) =>
                    onChange({
                      ...node,
                      timeout_target_node_id: event.target.value || null,
                    })
                  }
                >
                  <option value="">{t("wf.inspector.approval_default_target")}</option>
                  {botTargets.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="wf-field">
                <span>{t("wf.inspector.approval_timeout_note")}</span>
                <input
                  type="text"
                  value={node.timeout_note}
                  disabled={readOnly}
                  placeholder={t("wf.inspector.approval_timeout_note_placeholder")}
                  onChange={(event) => onChange({ ...node, timeout_note: event.target.value })}
                />
              </label>
              <p className="wf-muted wf-small">{t("wf.inspector.approval_timeout_rework_fail_hint")}</p>
            </>
          ) : null}
        </>
      ) : (
        <p className="wf-muted wf-small">{t("wf.inspector.approval_wait_forever_hint")}</p>
      )}
    </div>
  );
}

function OutputInspector({
  node,
  graph,
  onChange,
  readOnly,
}: {
  node: OutputNode;
  graph: WorkflowGraph;
  onChange: (node: OutputNode) => void;
  readOnly: boolean;
}) {
  const incoming = incomingEdgeOptions(graph, node.id);
  return (
    <div className="wf-form-stack">
      <p className="wf-muted">{t("wf.inspector.output_hint")}</p>
      {incoming.length === 0 ? (
        <p className="wf-inline-alert is-warning">{t("wf.inspector.output_no_incoming")}</p>
      ) : null}
      {incoming.map((edge) => {
        const deliverable = node.deliverables.find((item) => item.edge_id === edge.id);
        const checked = deliverable !== undefined;
        const from = findNode(graph, edge.from_node);
        return (
          <div className="wf-output-row" key={edge.id}>
            <label className="wf-check">
              <input
                type="checkbox"
                checked={checked}
                disabled={readOnly}
                onChange={(event) => {
                  if (event.target.checked) {
                    onChange({
                      ...node,
                      deliverables: [
                        ...node.deliverables,
                        { edge_id: edge.id, name: edge.artifact },
                      ],
                    });
                  } else {
                    onChange({
                      ...node,
                      deliverables: node.deliverables.filter((item) => item.edge_id !== edge.id),
                    });
                  }
                }}
              />
              <span>
                {from?.title ?? t("wf.inspector.unknown_source")} → {edge.artifact}
              </span>
            </label>
            {checked ? (
              <input
                type="text"
                aria-label={t("wf.inspector.display_name")}
                value={deliverable?.name ?? ""}
                disabled={readOnly}
                placeholder={t("wf.inspector.display_name")}
                onChange={(event) =>
                  onChange({
                    ...node,
                    deliverables: node.deliverables.map((item) =>
                      item.edge_id === edge.id ? { ...item, name: event.target.value } : item,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function EdgeInspector({
  graph,
  edge,
  onChangeEdge,
  onDeleteEdge,
  readOnly,
}: {
  graph: WorkflowGraph;
  edge: GraphEdge;
  onChangeEdge: (edge: GraphEdge) => void;
  onDeleteEdge: (edgeId: string) => void;
  readOnly: boolean;
}) {
  const from = findNode(graph, edge.from_node);
  const to = findNode(graph, edge.to_node);
  const ports = from ? outPortsForNode(from) : ["out"];
  return (
    <div className="wf-form-stack">
      <section className="wf-inspector-card">
        <h4>{t("wf.inspector.edge_title")}</h4>
        <p>
          {from?.title ?? t("wf.inspector.unknown_source")} → {to?.title ?? t("wf.inspector.unknown_target")}
        </p>
      </section>
      {from?.type === "condition" ? (
        <label className="wf-field">
          <span>{t("wf.inspector.edge_branch")}</span>
          <select
            value={edge.from_port}
            disabled={readOnly}
            onChange={(event) => onChangeEdge({ ...edge, from_port: event.target.value })}
          >
            {from.branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.label}
              </option>
            ))}
            <option value="else">{t("wf.condition.else")}</option>
          </select>
        </label>
      ) : null}
      <label className="wf-field">
        <span>{t("wf.inspector.edge_artifact")}</span>
        <input
          type="text"
          value={edge.artifact}
          disabled={readOnly}
          placeholder={t("wf.inspector.edge_artifact_placeholder")}
          onChange={(event) => onChangeEdge({ ...edge, artifact: event.target.value })}
        />
      </label>
      <p className="wf-muted wf-small">{t("wf.inspector.edge_artifact_hint")}</p>
      <label className="wf-field">
        <span>{t("wf.inspector.edge_alias")}</span>
        <input
          type="text"
          value={edge.alias ?? ""}
          disabled={readOnly}
          placeholder={t("wf.inspector.optional")}
          onChange={(event) =>
            onChangeEdge({ ...edge, alias: event.target.value.trim() ? event.target.value : undefined })
          }
        />
      </label>
      <label className="wf-field">
        <span>{t("wf.inspector.edge_rule")}</span>
        <input
          type="text"
          value={edge.rule ?? ""}
          disabled={readOnly}
          placeholder={t("wf.inspector.edge_rule_placeholder")}
          onChange={(event) =>
            onChangeEdge({ ...edge, rule: event.target.value.trim() ? event.target.value : undefined })
          }
        />
      </label>
      <button
        type="button"
        className="wf-danger-btn"
        disabled={readOnly}
        onClick={() => onDeleteEdge(edge.id)}
      >
        <WfIcon name="trash" size={14} />
        {t("wf.action.delete_edge")}
      </button>
      <span className="wf-visually-hidden">
        {ports.length}
        {portLabel(from ?? ({ type: "output" } as unknown as GraphNode), edge.from_port)}
      </span>
    </div>
  );
}

export function NodeInspector({
  graph,
  selectedNodeId,
  selectedEdgeId,
  bots,
  issues: _issues,
  onChangeNode,
  onChangeEdge,
  onDeleteNode,
  onDeleteEdge,
  onSelectNode,
  onAuthorizeBot,
  onCreatePlaceholderBot,
  onAddBotToLoop,
  readOnly = false,
}: NodeInspectorProps) {
  const node = selectedNodeId ? findNode(graph, selectedNodeId) : null;
  const edge = selectedEdgeId ? findEdge(graph, selectedEdgeId) : null;
  const nodeIssues = useMemo(() => {
    const all = validateGraph(graph, {
      bots: Object.fromEntries(
        bots.map((bot) => [bot.id, { exists: true, authorized: bot.authorized }]),
      ),
    });
    return all.filter(
      (issue) =>
        (selectedNodeId && issue.node_id === selectedNodeId) ||
        (selectedEdgeId && issue.edge_id === selectedEdgeId),
    );
  }, [bots, graph, selectedEdgeId, selectedNodeId]);
  if (!node && !edge) {
    return (
      <div className="wf-inspector-empty" data-testid="wf-inspector-empty">
        <span className="wf-inspector-empty-icon" aria-hidden="true">
          <WfIcon name="settings" size={20} />
        </span>
        <h3>{t("wf.inspector.empty_title")}</h3>
        <p>{t("wf.inspector.empty_hint")}</p>
      </div>
    );
  }

  return (
    <div className="wf-inspector" data-testid="wf-inspector">
      {node ? (
        <>
          <header className="wf-inspector-head">
            <div>
              <span className="wf-inspector-type">
                <WfIcon name={node.type === "bot" ? "bot" : node.type === "trigger" ? "trigger" : node.type === "condition" ? "condition" : node.type === "join" ? "join" : node.type === "loop" ? "loop" : node.type === "approval" ? "approval" : "output"} size={13} />
                {humanNodeType(node.type)}
              </span>
              <input
                className="wf-title-input"
                aria-label={t("wf.inspector.node_title")}
                value={node.title}
                disabled={readOnly}
                onChange={(event) => onChangeNode({ ...node, title: event.target.value })}
              />
            </div>
            <button
              type="button"
              className="wf-icon-btn is-danger"
              aria-label={t("wf.action.delete_node")}
              disabled={readOnly}
              onClick={() => onDeleteNode(node.id)}
            >
              <WfIcon name="trash" size={15} />
            </button>
          </header>
          <IssueList issues={nodeIssues} onSelectNode={onSelectNode} />
          {node.type === "bot" ? (
            <BotInspector
              node={node}
              graph={graph}
              bots={bots}
              readOnly={readOnly}
              onChange={onChangeNode}
              onAuthorizeBot={onAuthorizeBot}
              onCreatePlaceholderBot={onCreatePlaceholderBot}
            />
          ) : null}
          {node.type === "trigger" ? (
            <TriggerInspector node={node} readOnly={readOnly} onChange={onChangeNode} />
          ) : null}
          {node.type === "condition" ? (
            <ConditionInspector node={node} graph={graph} readOnly={readOnly} onChange={onChangeNode} />
          ) : null}
          {node.type === "join" ? (
            <div className="wf-form-stack">
              <JoinFields node={node} incomingCount={nodeIncomingEdges(graph, node.id).length} />
            </div>
          ) : null}
          {node.type === "loop" ? (
            <LoopInspector
              node={node}
              graph={graph}
              bots={bots}
              readOnly={readOnly}
              onChange={onChangeNode}
              onAddBotToLoop={onAddBotToLoop}
            />
          ) : null}
          {node.type === "approval" ? (
            <ApprovalInspector node={node} graph={graph} readOnly={readOnly} onChange={onChangeNode} />
          ) : null}
          {node.type === "output" ? (
            <OutputInspector node={node} graph={graph} readOnly={readOnly} onChange={onChangeNode} />
          ) : null}
        </>
      ) : null}
      {edge ? (
        <EdgeInspector
          graph={graph}
          edge={edge}
          readOnly={readOnly}
          onChangeEdge={onChangeEdge}
          onDeleteEdge={onDeleteEdge}
        />
      ) : null}
    </div>
  );
}

function JoinFields({
  node,
  incomingCount,
}: {
  node: JoinNode;
  incomingCount: number;
}) {
  const unsupported = node.mode !== "all" || node.quorum !== undefined;
  return (
    <>
      <p className="wf-inspector-type">{t("wf.join.all")}</p>
      <p className="wf-muted">
        {incomingCount > 0
          ? t("wf.inspector.join_summary", { p0: incomingCount })
          : t("wf.inspector.join_no_inputs")}
      </p>
      {unsupported ? (
        <p className="wf-inline-alert is-warning" role="alert">
          <WfIcon name="warning" size={14} />
          {t("wf.inspector.join_early_release_rejected")}
        </p>
      ) : null}
      <p className="wf-muted wf-small">{t("wf.inspector.join_all_hint")}</p>
    </>
  );
}
