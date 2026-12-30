import React, { useId, useState } from "react";
import type { CitationItem } from "../../services/types";
import { sourceKind, sourceMarker, sourceTitle } from "./AnswerPresentation";

const PREVIEW_SOURCES = 3;
const PREVIEW_CHARS = 220;

function metadata(item: CitationItem): string[][] {
    return [
        ["Type", item.artifactType], ["ID", item.artifactId],
        ["Path", item.sourcePath], ["Endpoint", item.sourceEndpoint || item.endpointPath],
        ["Version", item.version], ["Commit", item.commitId],
        ["Recorded", item.timestamp], ["Location", item.locationHint],
    ].filter((field): field is string[] => Boolean(field[1] && field[1] !== "n/a"));
}

const Citation: React.FC<{ item: CitationItem; index: number }> = ({ item, index }) => {
    const [expanded, setExpanded] = useState(false);
    const [full, setFull] = useState(false);
    const [copied, setCopied] = useState(false);
    const id = useId();
    const marker = sourceMarker(item);
    const title = sourceTitle(item);
    const kind = sourceKind(item);
    const fields = metadata(item);
    const snippet = item.summary || "No evidence snippet available.";
    const long = snippet.length > PREVIEW_CHARS;

    const copy = async () => {
        const text = [[marker, title].filter(Boolean).join(" "), ...fields.map(row => row.join(": ")), snippet].join("\n");
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
        } catch {
            // Browsers may block clipboard access. The expanded text is still selectable.
            setCopied(false);
        }
    };

    return (
        <li className="bg-slate-900/60 rounded-lg overflow-hidden border border-white/5 w-full">
            <button
                type="button"
                title={expanded ? "Collapse" : "Expand"}
                aria-expanded={expanded}
                aria-controls={id}
                data-testid={`citation-toggle-${index}`}
                onClick={() => setExpanded(!expanded)}
                className="flex items-start gap-2 text-left p-2.5 w-full text-xs hover:bg-slate-700/40"
            >
                {marker && <span className="text-cyan-300 shrink-0">{marker}</span>}
                <span className="min-w-0 flex-1">
                    <span className="block break-words font-semibold text-slate-100">{title}</span>
                    {title !== kind && <span className="block text-[11px] mt-0.5 text-slate-400">{kind}</span>}
                </span>
                <span aria-hidden="true" className="text-slate-300">{expanded ? "−" : "+"}</span>
            </button>
            <div id={id} hidden={!expanded} data-testid={`citation-details-${index}`}>
                {expanded && (
                    <div className="p-3 space-y-2 border-t border-white/10 text-[11px] leading-relaxed">
                        <p data-testid={`citation-snippet-${index}`} className="whitespace-pre-wrap break-words text-slate-200">
                            {long && !full ? snippet.slice(0, PREVIEW_CHARS) + "..." : snippet}
                        </p>
                        {long && (
                            <button type="button" className="text-cyan-300" onClick={() => setFull(!full)}>
                                {full ? "Show less" : "Show full excerpt"}
                            </button>
                        )}
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                            {fields.map(([label, value]) => (
                                <React.Fragment key={label}>
                                    <dt className="text-slate-400">{label}</dt>
                                    <dd className="text-slate-300 break-all">{value}</dd>
                                </React.Fragment>
                            ))}
                        </dl>
                        {typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function" && (
                            <button type="button" className="text-cyan-300" data-testid={`citation-copy-${index}`} onClick={copy}>
                                {copied ? "Copied" : "Copy source details"}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </li>
    );
};

export const CitationList: React.FC<{ citations: CitationItem[]; coverage?: string }> = ({ citations, coverage }) => {
    const [all, setAll] = useState(false);
    const listId = useId();
    if (!citations.length) return null;

    return (
        <div className="space-y-2" data-testid="citation-list">
            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-300">
                <span className="font-semibold">Supporting sources</span>
                {coverage && <span>{coverage}</span>}
            </div>
            <ul id={listId} className="space-y-1.5">
                {(all ? citations : citations.slice(0, PREVIEW_SOURCES)).map((citation, index) => (
                    <Citation key={`${citation.artifactId}-${index}`} item={citation} index={index} />
                ))}
            </ul>
            {citations.length > PREVIEW_SOURCES && (
                <button type="button" aria-controls={listId} aria-expanded={all} onClick={() => setAll(!all)}
                    className="text-xs text-cyan-300 hover:text-cyan-100">
                    {all ? "Show fewer sources" : "Show all " + citations.length + " sources"}
                </button>
            )}
        </div>
    );
};

export default CitationList;
