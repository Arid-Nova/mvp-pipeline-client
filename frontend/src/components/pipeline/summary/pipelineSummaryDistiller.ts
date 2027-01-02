import { deriveWorkflowEvidence } from '../workflowEvidence';
import type { CardType, Connection, NodeData } from '../models';

export interface DistilledSummaryNode {
    id: string;
    stage: string;
    cardType: CardType;
    status: NodeData['status'];
    facts: Record<string, unknown>;
}

export interface DistilledSummaryPayload {
    distilled: true;
    system_name?: string;
    repositories?: Array<{
        repoUrl?: string;
        branch?: string;
        commitId?: string;
        language?: string;
    }>;
    nodes: DistilledSummaryNode[];
    connections: Array<{ source: string; target: string }>;
}

// Human-readable architectural labels (matches SummaryModal's `Path: A ⭢ B` display)
const STAGE_LABELS: Record<CardType, string> = {
    SYSTEM_INPUT: 'System Scope',
    UPLOAD_IR: 'Architecture Snapshot',
    MULTI_REPO: 'Architecture Extraction',
    IR_HOLDER: 'Architecture Snapshot',
    COMPONENT_GENERATE: 'Component & Policy Indexing',
    COMPONENT_HOLDER: 'Component & Policy Indexing',
    FORMAL_VERIFY: 'Formal Policy Verification',
    FORMAL_VIZ: 'Verification Visualization',
    VISUALIZATION: 'Architecture Visualization',
    SCENARIO_GENERATE: 'Authorization Scenario Analysis',
    VERIFICATION_COMPARISON: 'Verification Coverage Comparison',
    CHANGE_IMPACT: 'Change Impact Analysis',
    SECURITY_REGRESSION: 'Security Drift Detection',
    AEGIS: 'Latent Vulnerability Analysis',
    PROMPT_GENERATE: 'Test Prompt Synthesis',
    TEST_GENERATE: 'Test Suite Generation',
    TEST_EXECUTOR: 'Test Execution',
};

// Pure pass-through, input-only, or visualization cards whose edges get contracted
const PASSTHROUGH_TYPES = new Set<CardType>([
    'SYSTEM_INPUT',
    'IR_HOLDER',
    'UPLOAD_IR',
    'VISUALIZATION',
    'FORMAL_VIZ',
    'COMPONENT_HOLDER'
]);

function countKeys(obj: unknown): number {
    return obj && typeof obj === 'object' && !Array.isArray(obj)
        ? Object.keys(obj as Record<string, unknown>).length
        : 0;
}

function extractNodeFacts(node: NodeData, hasCompletedComponentGen: boolean): Record<string, unknown> | null {
    const data = (node.data || {}) as Record<string, any>;

    // Skip COMPONENT_HOLDER if COMPONENT_GENERATE already captured the same index
    if (node.type === 'COMPONENT_HOLDER' && hasCompletedComponentGen) {
        return null;
    }

    switch (node.type) {
        case 'MULTI_REPO':
        case 'UPLOAD_IR': {
            const ir = data.payload?.irJson;
            const meta = Array.isArray(data.payload?.metadata) ? data.payload.metadata : [];
            return extractIrFacts(ir, data.payload?.systemName, meta);
        }

        case 'COMPONENT_GENERATE': {
            const ir = data.payload?.irJson;
            const endpoints = ir?.endpointIndex?.endpoints || ir?.endpoints;
            const components = ir?.componentIndex?.components || ir?.components;
            const authVectors = data.payload?.additional;
            const vectorList = Array.isArray(authVectors?.vectors)
                ? authVectors.vectors
                : Array.isArray(authVectors)
                    ? authVectors
                    : undefined;
            return {
                systemName: data.payload?.systemName,
                componentCount: Array.isArray(components) ? components.length : countKeys(components),
                endpointCount: Array.isArray(endpoints) ? endpoints.length : countKeys(endpoints),
                authVectorCount: vectorList?.length,
                hasAuthorizationVectors: Boolean(authVectors),
                jsSecurityStatus: ir?.componentIndex?.javascriptExtraction?.securityAnalysis?.status,
            };
        }

        case 'COMPONENT_HOLDER': {
            const cp = data.componentPayload;
            if (!cp) return null;
            return {
                componentCount: Array.isArray(cp.components) ? cp.components.length : countKeys(cp.components),
                endpointCount: Array.isArray(cp.endpoints) ? cp.endpoints.length : countKeys(cp.endpoints),
                hasAuthorizationVectors: Boolean(cp.authvecid),
            };
        }

        case 'FORMAL_VERIFY': {
            const vr = data.verificationResult;
            if (!vr) return null;
            const suggestions = Array.isArray(vr.suggestions) ? vr.suggestions : [];
            return {
                status: vr.status,
                violationCount: suggestions.length,
                topViolations: suggestions.slice(0, 6).map((s: any) => ({
                    endpoint: s.endpoint_name || s.id,
                    issue: s.reason || s.message || s.type,
                })),
            };
        }

        case 'SCENARIO_GENERATE': {
            const scenarios: any[] = data.scenarioPayload?.scenarios || [];
            if (scenarios.length === 0) return null;

            const sensitivityCounts: Record<string, number> = {};
            let inconsistentCount = 0;
            let piiCount = 0;
            let bolaRiskCount = 0;
            let adversarialCount = 0;
            const topFindings: Array<Record<string, unknown>> = [];

            for (const s of scenarios) {
                const sem = s.hybrid_enrichment?.semantic;
                const sens = sem?.sensitivity_type || s.sensitivity_type || 'UNKNOWN';
                sensitivityCounts[sens] = (sensitivityCounts[sens] || 0) + 1;

                const hasInconsistency = Array.isArray(s.policy_inconsistencies) && s.policy_inconsistencies.length > 0;
                if (hasInconsistency) inconsistentCount++;
                if (sem?.handles_pii) piiCount++;
                if (sem?.bola_risk) bolaRiskCount++;
                const adv = s.hybrid_enrichment?.adversarial_proposals;
                if (Array.isArray(adv)) adversarialCount += adv.length;

                if ((hasInconsistency || sem?.bola_risk) && topFindings.length < 6) {
                    topFindings.push({
                        service: s.service_name,
                        endpoint: `${s.method || ''} ${s.endpoint || ''}`.trim(),
                        inconsistencies: s.policy_inconsistencies?.length || 0,
                        bolaRisk: Boolean(sem?.bola_risk),
                        sensitivity: sens,
                    });
                }
            }

            return {
                totalScenarios: scenarios.length,
                policyInconsistencyCount: inconsistentCount,
                sensitivityCounts,
                piiEndpointCount: piiCount,
                bolaRiskCount,
                adversarialProposalCount: adversarialCount,
                targetedServices: data.targetedServices,
                topRiskEndpoints: topFindings,
            };
        }

        case 'VERIFICATION_COMPARISON': {
            const cr = data.comparisonResult;
            if (!cr) return null;
            return {
                totalVerificationFindings: cr.totalSuggestions,
                inconsistentScenarioCount: cr.totalScenarios,
                mappedCoverage: cr.mappedCoverage,
                inconsistencyRatePercent:
                    typeof cr.inconsistencyRate === 'number'
                        ? Number(cr.inconsistencyRate.toFixed(1))
                        : cr.inconsistencyRate,
            };
        }

        case 'CHANGE_IMPACT': {
            const ci = data.changeImpactPayload;
            if (!ci) return null;
            const changes = Array.isArray(ci.changes) ? ci.changes : [];
            return {
                analysis: ci.analysis,
                totalChanges: changes.length,
                affectedServices: data.targetedServices || [],
                sampleChanges: changes.slice(0, 6).map((c: any) => ({
                    path: c.path,
                    type: c.changeType || c.type,
                })),
            };
        }

        case 'SECURITY_REGRESSION': {
            const rp = data.regressionPayload;
            if (!rp) return null;
            return {
                baseIssueCount: rp.baseCount,
                targetIssueCount: rp.targetCount,
                introducedCount: rp.introduced?.length || 0,
                resolvedCount: rp.resolved?.length || 0,
                persistentCount: rp.persistent?.length || 0,
                topIntroduced: (rp.introduced || []).slice(0, 5).map((r: any) => r.endpoint_name || r.id),
            };
        }

        case 'AEGIS': {
            const report = data.securityReport || data.payload?.securityReport || data.payload?.aegisResult;
            if (!report) return null;
            const findings = report.findings || report.vulnerabilities || report.issues;
            return {
                status: report.status,
                analysis: report.analysis,
                findingsCount: Array.isArray(findings) ? findings.length : report.totalFindings,
                summary: typeof report.summary === 'string' ? report.summary.slice(0, 300) : report.summary,
            };
        }

        case 'PROMPT_GENERATE': {
            const prompts = data.promptPayload?.prompts;
            if (!Array.isArray(prompts) || prompts.length === 0) return null;
            return {
                promptCount: prompts.length,
                targetLanguage: data.language || 'java',
            };
        }

        case 'TEST_GENERATE': {
            const ts = data.testSuitePayload;
            if (!ts) return null;
            return {
                model: data.selectedLlm || 'gpt-5-mini',
                generatedCount: ts.generated ?? ts.tests?.length ?? 0,
                failedCount: ts.failed ?? 0,
                sampleErrors: (ts.errors || []).slice(0, 3).map((e: any) => e.error || String(e)),
            };
        }

        case 'TEST_EXECUTOR': {
            return {
                queuedTestCount: Array.isArray(data.tests) ? data.tests.length : 0,
                executionSummary: data.testExecutionSummary || null,
            };
        }

        default:
            break;
    }

    // Fallback: reuse existing bounded workflowEvidence extractor (covers JavaScript cards & future types)
    const fallback = deriveWorkflowEvidence([node])[0];
    if (!fallback) return null;
    try {
        return JSON.parse(fallback.summary);
    } catch {
        return { summary: fallback.summary };
    }
}

/**
 * Contracts edges around dropped/pass-through nodes so downstream branches stay connected.
 */
function contractConnections(
    connections: Connection[],
    keptIds: Set<string>
): Array<{ source: string; target: string }> {
    const outgoing = new Map<string, string[]>();
    for (const c of connections) {
        const list = outgoing.get(c.source) || [];
        list.push(c.target);
        outgoing.set(c.source, list);
    }

    const edges: Array<{ source: string; target: string }> = [];
    const seen = new Set<string>();

    keptIds.forEach((startId) => {
        const visited = new Set<string>([startId]);
        const queue = [...(outgoing.get(startId) || [])];

        while (queue.length > 0) {
            const curr = queue.shift()!;
            if (visited.has(curr)) continue;
            visited.add(curr);

            if (keptIds.has(curr)) {
                const key = `${startId}->${curr}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    edges.push({ source: startId, target: curr });
                }
            } else {
                for (const next of outgoing.get(curr) || []) {
                    if (!visited.has(next)) queue.push(next);
                }
            }
        }
    });

    return edges;
}

export function distillPipelineForSummary(
    nodes: NodeData[],
    connections: Connection[]
): DistilledSummaryPayload {
    const systemInput = nodes.find((n) => n.type === 'SYSTEM_INPUT');
    const irSource = nodes.find((n) => n.type === 'UPLOAD_IR' || n.type === 'MULTI_REPO');
    const systemName =
        systemInput?.data?.systemName ||
        irSource?.data?.payload?.systemName ||
        irSource?.data?.payload?.irJson?.name;

    const repositories = (systemInput?.data?.repositories || irSource?.data?.payload?.metadata || []).map(
        (r: any) => ({
            repoUrl: r.repoUrl,
            branch: r.branch || 'master',
            commitId: r.commitId || 'HEAD',
            language: r.language || 'java',
        })
    );

    const hasCompletedComponentGen = nodes.some(
        (n) => n.type === 'COMPONENT_GENERATE' && n.status === 'completed'
    );

    const distilledNodes: DistilledSummaryNode[] = [];
    for (const node of nodes) {
        if (node.status !== 'completed') continue;
        if (PASSTHROUGH_TYPES.has(node.type)) continue;

        const facts = extractNodeFacts(node, hasCompletedComponentGen);
        if (!facts || Object.keys(facts).length === 0) continue;

        distilledNodes.push({
            id: node.id,
            stage: STAGE_LABELS[node.type] || node.type,
            cardType: node.type,
            status: node.status,
            facts,
        });
    }

    const keptIds = new Set(distilledNodes.map((n) => n.id));
    const contracted = contractConnections(connections, keptIds);

    return {
        distilled: true,
        ...(systemName ? { system_name: systemName } : {}),
        ...(repositories.length > 0 ? { repositories } : {}),
        nodes: distilledNodes,
        connections: contracted,
    };
}

function extractIrFacts(ir: any, systemName?: string, meta: any[] = []): Record<string, unknown> {
    const microservices: any[] = Array.isArray(ir?.microservices)
        ? ir.microservices
        : ir?.services && typeof ir.services === 'object'
            ? Object.values(ir.services)
            : [];

    let totalEndpoints = 0;
    let totalControllers = 0;
    let totalEntities = 0;
    let totalInternalCalls = 0;

    const serviceStats: Array<{ name: string; endpoints: number; calls: number; entities: number }> = [];

    for (const ms of microservices) {
        const name = ms?.name || ms?.serviceName || ms?.id;
        const controllers = Array.isArray(ms?.controllers) ? ms.controllers : [];
        const directEndpoints = Array.isArray(ms?.endpoints)
            ? ms.endpoints.length
            : countKeys(ms?.endpoints);
        const controllerEndpoints = controllers.reduce((sum: number, c: any) => {
            const methods = Array.isArray(c?.methods)
                ? c.methods.length
                : Array.isArray(c?.endpoints)
                    ? c.endpoints.length
                    : 0;
            return sum + methods;
        }, 0);

        const epCount = directEndpoints || controllerEndpoints;
        const entCount = Array.isArray(ms?.entities)
            ? ms.entities.length
            : Array.isArray(ms?.models)
                ? ms.models.length
                : countKeys(ms?.entities);
        const callCount = Array.isArray(ms?.restCalls)
            ? ms.restCalls.length
            : Array.isArray(ms?.calls)
                ? ms.calls.length
                : Array.isArray(ms?.dependencies)
                    ? ms.dependencies.length
                    : 0;

        totalControllers += controllers.length;
        totalEndpoints += epCount;
        totalEntities += entCount;
        totalInternalCalls += callCount;

        if (name) {
            serviceStats.push({ name, endpoints: epCount, calls: callCount, entities: entCount });
        }
    }

    // Also check top-level call graph edges if present on the IR
    const topLevelLinks =
        (Array.isArray(ir?.connections) && ir.connections.length) ||
        (Array.isArray(ir?.calls) && ir.calls.length) ||
        (Array.isArray(ir?.communications) && ir.communications.length) ||
        (Array.isArray(ir?.edges) && ir.edges.length) ||
        0;

    const sortedByActivity = [...serviceStats].sort(
        (a, b) => (b.endpoints + b.calls) - (a.endpoints + a.calls)
    );
    const hasActivityMetrics = sortedByActivity.some((s) => s.endpoints > 0 || s.calls > 0);
    const totalServices = microservices.length;

    // Pick top hubs when metrics exist; otherwise take a small clearly-labeled representative sample
    const representative = sortedByActivity.slice(0, 8);

    const facts: Record<string, unknown> = {
        system: systemName || ir?.name || 'Unknown System',
        repositoryCount: meta.length || undefined,
        languages: Array.from(new Set(meta.map((m: any) => m.language || 'java'))),
        totalMicroservicesDiscovered: totalServices,
        ...(totalControllers > 0 ? { totalControllers } : {}),
        ...(totalEndpoints > 0 ? { totalEndpoints } : {}),
        ...(totalEntities > 0 ? { totalEntities } : {}),
        ...(totalInternalCalls || topLevelLinks
            ? { totalInterServiceCalls: totalInternalCalls || topLevelLinks }
            : {}),
    };

    if (totalServices > 0) {
        if (hasActivityMetrics) {
            facts.mostActiveServicesSample = representative.map((s) => ({
                service: s.name,
                endpoints: s.endpoints,
                outboundCalls: s.calls,
            }));
        } else {
            facts.exampleServiceNames = representative.map((s) => s.name);
        }

        if (totalServices > representative.length) {
            facts.samplingNote =
                `All ${totalServices} microservices were successfully discovered; ` +
                `only ${representative.length} examples are listed here for brevity (the other ` +
                `${totalServices - representative.length} are NOT missing).`;
        }
    }

    return facts;
}