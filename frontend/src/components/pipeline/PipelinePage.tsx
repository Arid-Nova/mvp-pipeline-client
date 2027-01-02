import { runJavaScriptStage, unsupportedDownstreamReason, sourceLanguages, securityReportFromPayload } from '../../utils/javascriptWorkflow';
import { postJavaScriptStage } from '../../services/api';
import { JavaScriptAnalysisCard } from './cards/JavaScriptAnalysisCard';
import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { 
    fetchIRFromRepo, 
    verifySystem, 
    createComponent,
    generateAuthVectors,
    generateScenarios,
    generatePrompts,
    generateTestSuites,
    analyzeAegis,
    fetchChangeImpact,
    saveSession,
    loadSession,
    recordUserFeedback,
    summarizePipelineResults
} from '../../services/api';
import { canonicalizeGithubUrl } from '../../utils/githubUrl';
import { track, PipelineEvent } from '../../analytics/posthog';
import { PIPELINE_TEMPLATES } from './configs/PipelineTemplates';
import { RepositoryInput, VerificationInput } from '../../services/types';
import { distillPipelineForSummary } from './summary/pipelineSummaryDistiller';
import { CardType, SystemPayload, ComponentPayload, PipelinePayload, NodeData, Connection, ScenarioPayload} from './models';

// Configuration and Constants
import { env } from '../../config';
import {CATEGORIES, VALID_CONNECTIONS} from './pipelineConfig'
import sessionDictionary from '../../utils/sessionDictionary.json';

// Card Components
import { SystemInputCard } from './cards/SystemInputCard';
import { ComponentGenerateCard } from './cards/ComponentGenerateCard';
import { ComponentHolderCard } from './cards/ComponentHolder';
import { IRHolderCard } from './cards/IRHolderCard';
import { FormalVerifyCard } from './cards/FormalVerifyCard';
import { UploadIRCard } from './cards/UploadIRCard';
import { FormalVizCard } from './cards/FormalVizCard';
import { VisualizationCard } from './cards/VisualizationCard';
import { AegisCard } from './cards/AegisCard';
import { TestExecutorCard } from './cards/TestExecutorCard';
import { TestGenerateCard } from './cards/TestGenerateCard';
import { PromptGenerateCard } from './cards/PromptGenerateCard';
import { ScenarioGenerateCard } from './cards/ScenarioGenerateCard';
import { IRGenerationCard } from './cards/IRGenerationCard';
import { VerificationComparisonCard } from './cards/VerificationComparisonCard';

// Canvas Components
import ChatbotPanel from '../chatbot/ChatbotPanel';
import { 
    deriveWorkflowQuestionSuggestions, 
    workflowQuestionSuggestionSignature,
    normalizeTestExecutionSummary 
} from './workflowQuestionSuggestions';
import { deriveWorkflowEvidence } from './workflowEvidence';
import { FeedbackModal } from './canvas/FeedbackModal';
import { PipelineCanvas } from './canvas/PipelineCanvas';
import { ToolboxSidebar } from './canvas/ToolboxSideBar';
import { PipelineHeader } from './canvas/PiplelineHeader';
import { ChangeImpactCard } from './cards/ChangeImpactCard';
import NotificationToast from '../generic/NotificationToast';
import { DemoWarningModal } from './canvas/DemoWarningModal';
import { SecurityRegressionCard } from './cards/SecurityRegressionCard';
import { Notification as ToastNotification } from '../../utils/notifications';

// Tour Component
import { PipelineTour } from './tour/PipelineTour';
import { TemplateLibraryModal } from './canvas/TemplateLibraryModal';

// CoT Summary Components 
import { SummaryStep, SummaryModal } from './summary/SummaryModal';
import { SummaryPrompt } from './summary/SummaryPrompt'

// Utilities
import { decompressPayload } from '../../utils/decompress';
import { ExportModal } from './export/ExportModal';
import { ValidatedSuggestion } from './planning/pipelineValidator';
import { APPLY_FAILURE_MESSAGES, ApplyFailureReason } from './planning/pipelineApplyFailures';
import {
    ApplyError,
    ApplyResult,
    MaterializedSuggestion,
    historyAfterApply,
    materializeSuggestion,
} from './planning/pipelineApplier';

// In-browser cache to avoid data resetting
let inMemoryPipelineCache: { 
    nodes: NodeData[], 
    connections: Connection[], 
    sessionName: string,
    sessionId: string | null
} | null = null;

const PipelinePage: React.FC = () => {
    const location = useLocation();
    const navigate = useNavigate();

    // Pipeline Tour State
    const [runTour, setRunTour] = useState(false);

    // Demo Warning State 
    const [showDemoWarning, setShowDemoWarning] = useState(false);

    // Zoom and Pan State
    const [scale, setScale] = useState(1);
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const [isPanning, setIsPanning] = useState(false);

    // Zoom constants
    const MIN_SCALE = 0.2;
    const MAX_SCALE = 2;
    const ZOOM_SENSITIVITY = 0.001;

    // Notification States
    const [notification, setNotification] = useState<ToastNotification | null>(null);

    // Feedback State
    const [showFeedback, setShowFeedback] = useState(false);

    // Summary States
    const [showSummaryPrompt, setShowSummaryPrompt] = useState(false);
    const [showSummaryModal, setShowSummaryModal] = useState(false);
    const [isSummarizing, setIsSummarizing] = useState(false);
    const [summarySteps, setSummarySteps] = useState<SummaryStep[]>([]);

    const summaryCacheRef = useRef(new Map());

    // History States (Undo/Redo)
    const [history, setHistory] = useState<{nodes: NodeData[], connections: Connection[]}[]>([{ nodes: [], connections: [] }]);
    const [historyIndex, setHistoryIndex] = useState(0);

    // Named Session State
    const [sessionName, setSessionName] = useState<string>(() => {
        if (inMemoryPipelineCache) return inMemoryPipelineCache.sessionName;
        return sessionStorage.getItem('pipeline_session_name') || '';
    });
    
    const [sessionId, setSessionId] = useState<string | null>(() => {
        if (inMemoryPipelineCache) return inMemoryPipelineCache.sessionId;
        return sessionStorage.getItem('pipeline_session_id');
    });

    const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);
    const lastSavedStateRef = useRef<string>('');

    // Export Modal State (should be a saved session to export)
    const [isExportModalOpen, setIsExportModalOpen] = useState(false);

    useEffect(() => {
        lastSavedStateRef.current = JSON.stringify({ nodes, connections });
    }, []);

    // Names Session Management 
    useEffect(() => {
        const generateSessionName = (): string => {
            const { adjectives, nouns } = sessionDictionary;
            
            const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
            const noun = nouns[Math.floor(Math.random() * nouns.length)];
            const date = new Date().toISOString().split('T')[0]; 
            
            return `${adj}-${noun}-${date}`;
        };

        if (!sessionName) {
            setSessionName(generateSessionName());
        }
    }, [sessionName]);

    const handleSaveSession = async (newName: string, isSaveAs: boolean = false) => {
        try {
            const canvasData = {
                nodes: nodes,               
                connections: connections,  
                viewport: {
                    scale: scale,           
                    offset: offset          
                },
                ui: {
                    expandedCategories: expandedCategories 
                }
            };

            const targetSessionId = isSaveAs ? undefined : (sessionId || undefined);
            const newSessionId = await saveSession(newName, canvasData, targetSessionId);
            
            setSessionName(newName);
            setSessionId(newSessionId);

            lastSavedStateRef.current = JSON.stringify({ nodes, connections });
            setHasUnsavedChanges(false);

            track(PipelineEvent.SESSION_SAVED, {
                isSaveAs,
                nodeCount: nodes.length,
                connectionCount: connections.length,
            });

            setNotification({
                type: 'success',
                message: 'Session saved successfully!',
                duration: 5000
            });
        } catch {
            setNotification({
                type: 'error',
                message: 'Failed to save session.',
                duration: 5000
            });   
        }
    };

    const handleLoadSession = async (targetSessionId: string) => {
        try {
            const sessionData = await loadSession(targetSessionId);

            const { name, canvas_data } = sessionData;
            
            // Setting the session identity
            setSessionName(name);
            setSessionId(targetSessionId);
            
            // Restoring Canvas State
            if (canvas_data.nodes) setNodes(canvas_data.nodes);
            if (canvas_data.connections) setConnections(canvas_data.connections);
            
            // Restoreing Viewport states
            if (canvas_data.ui?.expandedCategories)
                setExpandedCategories(canvas_data.ui.expandedCategories);

            lastSavedStateRef.current = JSON.stringify({ 
                nodes: canvas_data.nodes || [], 
                connections: canvas_data.connections || [] 
            });
            setHasUnsavedChanges(false);

            track(PipelineEvent.SESSION_LOADED, {
                nodeCount: (canvas_data.nodes || []).length,
                connectionCount: (canvas_data.connections || []).length,
            });

            setNotification({
                type: 'success',
                message: `Workspace loaded successfully!`,
                duration: 5000
            });
        } catch (error) {
            console.error("Failed to load session:", error);
            setNotification({
                type: 'error',
                message: 'Failed to load session data.',
                duration: 5000
            });   
        }
    };

    // Demo Warning 
    useEffect(() => {
        const checkWarning = () => {
            const isDemo = env.IS_DEMO_VERSION === 'true';
            const alreadyShown = sessionStorage.getItem('demo_warning_shown') === 'true';
            if (isDemo && !alreadyShown) {
                setShowDemoWarning(true);
            }
        };

        if (sessionStorage.getItem('trigger_pipeline_tour') === 'true') {
            setRunTour(true);
        } else {
            checkWarning();
        }

        const handleTriggerTour = () => {
            setShowDemoWarning(false); 
            setRunTour(true);
        };

        window.addEventListener('trigger-pipeline-tour', handleTriggerTour);
        return () => {
            window.removeEventListener('trigger-pipeline-tour', handleTriggerTour);
        };
    }, []);

    const handleWarningClose = () => {
        setShowDemoWarning(false);
        sessionStorage.setItem('demo_warning_shown', 'true');
    };

    // Tour Trigger from App
    useEffect(() => {
        if (sessionStorage.getItem('trigger_pipeline_tour') === 'true') {
            setRunTour(true);
        }

        const handleTriggerTour = () => {
            setRunTour(true);
        };

        window.addEventListener('trigger-pipeline-tour', handleTriggerTour);
        return () => {
            window.removeEventListener('trigger-pipeline-tour', handleTriggerTour);
        };
    }, []);

    const handleTourFinish = () => {
        setRunTour(false);
        sessionStorage.removeItem('trigger_pipeline_tour');

        document.body.style.pointerEvents = 'auto';
        document.body.style.overflow = 'auto';

        const isDemo = env.IS_DEMO_VERSION === 'true';
        const alreadyShown = sessionStorage.getItem('demo_warning_shown') === 'true';
        if (isDemo && !alreadyShown) {
            setShowDemoWarning(true);
        }
    };

    // Feedback from the user
    useEffect(() => {
        // Check if the user has already dealt with the feedback prompt
        if (localStorage.getItem('pipeline_feedback_handled') === 'true') {
            return;
        }

        let activeTimeMs = 0;
        let lastActivityTime = Date.now();
        // const TARGET_ACTIVE_TIME = 15; // 15 miliseconds for testing
        const TARGET_ACTIVE_TIME = 15 * 60 * 1000; // 15 minutes 

        // Function to ping activity
        const recordActivity = () => {
            lastActivityTime = Date.now();
        };

        // Listeners for active usage
        window.addEventListener('mousemove', recordActivity);
        window.addEventListener('keydown', recordActivity);
        window.addEventListener('click', recordActivity);

        // Check time accumulation every second
        const interval = setInterval(() => {
            const now = Date.now();
            // If the user interacted within the last 60 seconds, consider them "active"
            if (now - lastActivityTime < 60000) {
                activeTimeMs += 1000;
                
                if (activeTimeMs >= TARGET_ACTIVE_TIME) {
                    setShowFeedback(true);
                    clearInterval(interval); 
                }
            }
        }, 1000);

        return () => {
            clearInterval(interval);
            window.removeEventListener('mousemove', recordActivity);
            window.removeEventListener('keydown', recordActivity);
            window.removeEventListener('click', recordActivity);
        };
    }, []);

    const handleFeedbackSubmit = async (rating: number, comment: string) => {
        try {
            await recordUserFeedback({
                rating: rating,
                comments: comment
            });
            console.log("Feedback successfully submitted.");
        } catch (error) {
            console.error("Failed to submit feedback:", error);
        } finally {
            localStorage.setItem('pipeline_feedback_handled', 'true');
            setShowFeedback(false);
        }
    };

    const handleFeedbackSkip = () => {
        localStorage.setItem('pipeline_feedback_handled', 'true');
        setShowFeedback(false);
    };

    // History of Actions handling for Undo and Redo operations
    const MAX_HISTORY_STATES = 10;

    const saveHistory = useCallback((newNodes: NodeData[], newConnections: Connection[]) => {
        const newState = {
            nodes: newNodes.map(node => ({ ...node })),
            connections: newConnections.map(conn => ({ ...conn }))
        };

        setHistory(prev => {
            const slicedHistory = prev.slice(0, historyIndex + 1);
            const nextHistory = [...slicedHistory, newState];
           
            if (nextHistory.length > MAX_HISTORY_STATES) {
                return nextHistory.slice(nextHistory.length - MAX_HISTORY_STATES);
            }        
            return nextHistory;
        });

        setHistoryIndex(prev => Math.min(prev + 1, MAX_HISTORY_STATES - 1));
    }, [historyIndex]);

    const handleUndo = useCallback(() => {
        if (historyIndex > 0) {
            const prevIndex = historyIndex - 1;
            setHistoryIndex(prevIndex);
            setNodes(history[prevIndex].nodes);
            setConnections(history[prevIndex].connections);
            track(PipelineEvent.UNDO);
        }
    }, [history, historyIndex]);

    const handleRedo = useCallback(() => {
        if (historyIndex < history.length - 1) {
            const nextIndex = historyIndex + 1;
            setHistoryIndex(nextIndex);
            setNodes(history[nextIndex].nodes);
            setConnections(history[nextIndex].connections);
            track(PipelineEvent.REDO);
        }
    }, [history, historyIndex]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement;
            if (
                target.tagName === 'INPUT' ||
                target.tagName === 'TEXTAREA' ||
                target.isContentEditable
            ) {
                return;
            }

            // Detecting Mac vs Windows for the modifier key
            const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
            const isCtrlOrCmd = isMac ? event.metaKey : event.ctrlKey;

            if (isCtrlOrCmd && event.key.toLowerCase() === 'z' && !event.shiftKey) {
                event.preventDefault(); 
                handleUndo();
            }
            
            if (
                (isCtrlOrCmd && event.key.toLowerCase() === 'z' && event.shiftKey) ||
                (isCtrlOrCmd && event.key.toLowerCase() === 'y')
            ) {
                event.preventDefault(); 
                handleRedo();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [handleUndo, handleRedo]);

    // Zoom handling
    const handleWheel = (e: React.WheelEvent) => {
        if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const delta = -e.deltaY * ZOOM_SENSITIVITY;
            setScale(prev => Math.min(Math.max(prev + delta, MIN_SCALE), MAX_SCALE));
        } else {
            // Normal scroll pans the canvas
            setOffset(prev => ({
                x: prev.x - e.deltaX,
                y: prev.y - e.deltaY
            }));
        }
    };

    const handleCanvasMouseDown = (e: React.MouseEvent) => {
        // Pan with Middle Mouse or Space + Left Click
        if (e.button === 1 || (e.button === 0 && (e.target as HTMLElement).id === 'canvas-grid')) {
            setIsPanning(true);
        }
    };

    const handleCanvasMouseMove = (e: React.MouseEvent) => {
        if (isPanning) {
            setOffset(prev => ({
                x: prev.x + e.movementX,
                y: prev.y + e.movementY
            }));
        }
    };

    // --- Requesting Notification Permission ---
    useEffect(() => {
        if ('Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission();
        }
    }, []);
    
    // --- PERSISTENCE LOGIC ---
    // Initialize from session storage if available
    const [nodes, setNodes] = useState<NodeData[]>(() => {
        if (inMemoryPipelineCache) return inMemoryPipelineCache.nodes;

        try {
            const savedNodes = sessionStorage.getItem('pipeline_nodes');
            return savedNodes ? JSON.parse(savedNodes) : [];
        } catch (e) {
            console.warn("Failed to load pipeline state", e);
            return [];
        }
    });
    
    const [connections, setConnections] = useState<Connection[]>(() => {
        if (inMemoryPipelineCache) return inMemoryPipelineCache.connections;

        try {
            const savedConns = sessionStorage.getItem('pipeline_connections');
            return savedConns ? JSON.parse(savedConns) : [];
        } catch (e) {
            return [];
        }
    });

    const nodesRef = useRef(nodes);
    useEffect(() => { nodesRef.current = nodes; }, [nodes]);

    // --- COLLAPSIBLE SIDEBAR FOR ADDING NODES --- //
    const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>(() => {
        const initial: Record<string, boolean> = {};
        Object.keys(CATEGORIES).forEach(cat => initial[cat] = true);
        return initial;
    });

    const toggleCategory = (category: string) => {
        setExpandedCategories(prev => ({ ...prev, [category]: !prev[category] }));
    };

    useEffect(() => {
        inMemoryPipelineCache = { nodes, connections, sessionName, sessionId };

        const currentStateStr = JSON.stringify({ nodes, connections });
        if (currentStateStr !== lastSavedStateRef.current) {
            setHasUnsavedChanges(true);
        } else {
            setHasUnsavedChanges(false);
        }

        try {
            sessionStorage.setItem('pipeline_session_name', sessionName);
            if (sessionId) {
                sessionStorage.setItem('pipeline_session_id', sessionId);
            } else {
                sessionStorage.removeItem('pipeline_session_id');
            }

            const nodesToSave = nodes.map(node => {
                // Create a shallow copy of data
                const cleanData = { ...node.data };

                // Strip heavy payloads before saving to avoid QuotaExceededError
                if (cleanData.payload) {
                    cleanData.payload = {
                        ...cleanData.payload,
                        irJson: null // Don't persist IR JSON
                    };
                }
                if (cleanData.verificationResult) {
                    cleanData.verificationResult = undefined; // Don't persist results
                }
                if (cleanData.systemInfo) {
                    cleanData.systemInfo = undefined; // Don't persist context
                }
                if (cleanData.componentPayload) {
                    cleanData.componentPayload = { 
                        ...cleanData.componentPayload, 
                        components: null, 
                        endpoints: null
                    };
                }

                // If we strip data, we should reset status if it was 'completed' 
                // so the user knows they need to re-run/re-upload on refresh.
                let cleanStatus = node.status;
                if (node.type === 'UPLOAD_IR' || node.type === 'MULTI_REPO') {
                    // Inputs need to stay 'idle' if data is missing
                    if (node.status === 'completed') cleanStatus = 'idle';
                }

                return {
                    ...node,
                    data: cleanData,
                    status: cleanStatus
                };
            });

            sessionStorage.setItem('pipeline_nodes', JSON.stringify(nodesToSave));
            sessionStorage.setItem('pipeline_connections', JSON.stringify(connections));
        } catch (e) {
            console.warn("Failed to save pipeline state to session storage:", e);
        }
    }, [nodes, connections, sessionName, sessionId]);

    const clearPipeline = () => {
        if(window.confirm("Are you sure you want to clear the pipeline? This cannot be undone.")) {
            track(PipelineEvent.CLEARED, { nodeCount: nodes.length });
            setNodes([]);
            setConnections([]);
            setSessionName(''); 
            setSessionId(null);
            
            saveHistory([], []);
            inMemoryPipelineCache = null;
            sessionStorage.removeItem('pipeline_nodes');
            sessionStorage.removeItem('pipeline_connections');
        }
    };

    // Preconfigured pipelines
    const applyTemplate = (templateId: string) => {
        const template = PIPELINE_TEMPLATES.find(t => t.id === templateId);
        if (!template) return;

        if (nodes.length > 0) {
            const confirm = window.confirm("Applying a template will clear your current canvas. Continue?");
            if (!confirm) return;
        }

        const idMapping: Record<string, string> = {};
        const newNodes: NodeData[] = [];

        template.nodes.forEach(tNode => {
            const freshId = Math.random().toString(36).substr(2, 9);
            idMapping[tNode.tempId] = freshId;

            newNodes.push({
                id: freshId,
                type: tNode.type,
                x: tNode.x,
                y: tNode.y,
                data: {},
                status: 'idle',
                logs: []
            });
        });

        const newConnections: Connection[] = template.connections.map(tConn => ({
            id: Math.random().toString(36).substr(2, 9),
            source: idMapping[tConn.sourceTempId],
            target: idMapping[tConn.targetTempId]
        }));

        setNodes(newNodes);
        setConnections(newConnections);

        // Resetting the viewport
        setScale(1);
        setOffset({ x: 0, y: 0 });

        saveHistory(newNodes, newConnections);

        track(PipelineEvent.TEMPLATE_APPLIED, {
            templateId: template.id,
            templateName: template.name,
            nodeCount: newNodes.length,
        });
        
        setNotification({
            type: 'success',
            message: `Workspace Loaded!`,
            duration: 3000
        });
    };

    const [isTemplateLibraryOpen, setIsTemplateLibraryOpen] = useState(false);

    // Pipeline Execution States
    const [isLinking, setIsLinking] = useState<string | null>(null);
    const [isRunning, setIsRunning] = useState(false);
    const [pipelineRunId, setPipelineRunId] = useState<string>();
    const runCounterRef = useRef<number>(1);

    // Issue #60 (P60-M1-007): apply a selected ValidatedSuggestion, on an EMPTY canvas only.
    // The handler reads live state through this ref, never the UI's rendered `canvasIsEmpty`,
    // so even a stale handler reference cannot add a pipeline next to existing work.
    const liveCanvasRef = useRef({ nodes, connections, isRunning, history, historyIndex });
    liveCanvasRef.current = { nodes, connections, isRunning, history, historyIndex };

    const applyPipelineSuggestion = (suggestion: ValidatedSuggestion): ApplyResult => {
        const live = liveCanvasRef.current;
        const fail = (reason: ApplyFailureReason): ApplyResult => ({ ok: false, reason, message: APPLY_FAILURE_MESSAGES[reason] });

        // Guards, before anything is computed or changed. Never clears, saves, confirms or runs.
        if (live.nodes.length > 0) return fail('canvas_not_empty');
        if (live.isRunning) return fail('pipeline_running');

        // Compute everything first: graph, history, viewport and notification.
        let materialized: MaterializedSuggestion;
        try {
            materialized = materializeSuggestion(suggestion);
        } catch (error) {
            return fail(error instanceof ApplyError ? error.reason : 'invalid');
        }
        const next = historyAfterApply(
            live.history,
            live.historyIndex,
            { nodes: live.nodes, connections: live.connections },
            { nodes: materialized.nodes, connections: materialized.connections },
            MAX_HISTORY_STATES
        );
        const toConfigure = materialized.pendingConfiguration.filter((p) => p.kind === 'before_run').map((p) => p.cardTitle);
        const message = toConfigure.length
            ? `Pipeline added. Next: configure ${toConfigure.join(', ')}, then press Run.`
            : 'Pipeline added. Press Run when you are ready.';

        // Commit in one synchronous step (React batches these into a single render).
        setNodes(materialized.nodes);
        setConnections(materialized.connections);
        setHistory(next.history);
        setHistoryIndex(next.historyIndex);
        setScale(1);
        setOffset({ x: 0, y: 0 });
        setNotification({ type: 'success', message, duration: 5000 });
        liveCanvasRef.current = { ...live, nodes: materialized.nodes, connections: materialized.connections, history: next.history, historyIndex: next.historyIndex };

        return { ok: true, addedNodeIds: materialized.addedNodeIds, pendingConfiguration: materialized.pendingConfiguration };
    };

    // Pipeline Stoppage States     
    const abortControllerRef = useRef<AbortController | null>(null);
    const killSwitchRef = useRef<boolean>(false);
    // Dragging state
    const [dragNodeId, setDragNodeId] = useState<string | null>(null);
    const [touchDragNodeId, setTouchDragNodeId] = useState<string | null>(null);

    // Canvas dragging states 
    const lastTouchRef = useRef<{x: number, y: number} | null>(null);
    const pinchDistanceRef = useRef<number | null>(null);

    const canvasRef = useRef<HTMLDivElement>(null);

    // Chatbot context state
    const chatbotContext = useMemo(() => {
        const systemInput = nodes.find((node) => node.type === "SYSTEM_INPUT");
        const irSource = nodes.find((node) => node.type === "UPLOAD_IR");
        const irHolder = nodes.find((node) => node.type === "IR_HOLDER");
        const componentHolder = nodes.find((node) => node.type === "COMPONENT_HOLDER");
        const systemName = systemInput?.data?.systemName || irSource?.data?.payload?.systemName;
        const commitId = irSource?.data?.payload?.metadata?.[0]?.commitId;
        const irId = irSource?.data?.payload?.irJson?.id || irHolder?.data?.payload?.irJson?.id;
        const indexId = componentHolder?.data?.componentPayload?.id;
        // Send the IR content the frontend already holds so the chatbot can answer even when
        // the IR was never persisted server-side (e.g. a locally uploaded snapshot).
        const irPayload = irSource?.data?.payload?.irJson || irHolder?.data?.payload?.irJson;
        const workflowEvidence = deriveWorkflowEvidence(nodes);

        return {
            systemName,
            irId,
            indexId,
            runId: pipelineRunId,
            commitId,
            irPayload,
            workflowEvidence
        };
    }, [nodes, pipelineRunId]);

    const workflowQuestionSuggestionCacheRef = useRef<{
        signature: string;
        suggestions: ReturnType<typeof deriveWorkflowQuestionSuggestions>;
    } | null>(null);
    const workflowQuestionSuggestions = useMemo(() => {
        const signature = workflowQuestionSuggestionSignature(nodes, connections);
        const cached = workflowQuestionSuggestionCacheRef.current;
        if (cached?.signature === signature) return cached.suggestions;

        const suggestions = deriveWorkflowQuestionSuggestions(nodes, connections);
        workflowQuestionSuggestionCacheRef.current = { signature, suggestions };
        return suggestions;
    }, [nodes, connections]);

    // --- Actions ---
    const addNode = (type: CardType) => {
        const id = Math.random().toString(36).substr(2, 9);
        
        let newX = 100;
        let newY = 100;

        if (canvasRef.current) {
            const rect = canvasRef.current.getBoundingClientRect();
            
            const viewportCenterX = rect.width / 2;
            const viewportCenterY = rect.height / 2;

            newX = (viewportCenterX - offset.x) / scale - 150;
            newY = (viewportCenterY - offset.y) / scale - 100;
        }

        const stackingOffset = (nodes.length % 6) * 20;

        const newNode: NodeData = {
            id,
            type,
            x: newX + stackingOffset,
            y: newY + stackingOffset,
            data: {},
            status: 'idle',
            logs: []
        };
        
        setNodes(prev => [...prev, newNode]);
        saveHistory([...nodes, newNode], connections);

        track(PipelineEvent.CARD_ADDED, { cardType: type });
    };

    const deleteNode = (id: string) => {
        const deleted = nodes.find(n => n.id === id);
        const updatedNodes = nodes.filter(n => n.id !== id);
        const updatedConnections = connections.filter(c => c.source !== id && c.target !== id);

        setNodes(updatedNodes);
        setConnections(updatedConnections);

        saveHistory(updatedNodes, updatedConnections);

        track(PipelineEvent.CARD_DELETED, { cardType: deleted?.type });
    };

    const updateNodeData = useCallback((id: string, newData: Partial<NodeData['data']>) => {
        const updatedNodes = nodesRef.current.map(node =>
            node.id === id
                ? { ...node, data: { ...node.data, ...newData } }
                : node
        );
        nodesRef.current = updatedNodes;
        if (inMemoryPipelineCache) {
            inMemoryPipelineCache = { ...inMemoryPipelineCache, nodes: updatedNodes };
        }
        setNodes(updatedNodes);
    }, []);

    useEffect(() => {
        const routeState = location.state;
        if (!routeState || typeof routeState !== 'object'
            || !Object.prototype.hasOwnProperty.call(routeState, 'testExecutionCompletion')) {
            return;
        }

        const completion = (routeState as Record<string, unknown>).testExecutionCompletion;
        if (completion && typeof completion === 'object' && !Array.isArray(completion)) {
            const { nodeId, summary } = completion as Record<string, unknown>;
            const targetNode = typeof nodeId === 'string'
                ? nodes.find((node) => node.id === nodeId && node.type === 'TEST_EXECUTOR')
                : undefined;
            const normalizedSummary = normalizeTestExecutionSummary(summary);

            if (targetNode && normalizedSummary) {
                updateNodeData(targetNode.id, { testExecutionSummary: normalizedSummary });
            }
        }

        // Router state is a one-time handoff. Remove it after consumption so remounts
        // cannot apply the same completion to a later canvas state.
        navigate(`${location.pathname}${location.search}${location.hash}`, {
            replace: true,
            state: null,
        });
    }, [location.state, location.pathname, location.search, location.hash, nodes, updateNodeData, navigate]);

    const handleNodeDragStart = (e: React.DragEvent, id: string) => {
        setDragNodeId(id);
        e.dataTransfer.effectAllowed = 'move';
    };

    const handleCanvasDragOver = (e: React.DragEvent) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    };

    const handleCanvasDrop = (e: React.DragEvent) => {
        e.preventDefault();
        if (!dragNodeId || !canvasRef.current) return;

        const rect = canvasRef.current.getBoundingClientRect();
        
        // Adjust coordinates for Scale and Offset
        const x = (e.clientX - rect.left - offset.x) / scale - 150; 
        const y = (e.clientY - rect.top - offset.y) / scale - 50;

        const updatedNodes = nodes.map(n => n.id === dragNodeId ? { ...n, x, y } : n);

        setNodes(updatedNodes);
        setDragNodeId(null);

        saveHistory(updatedNodes, connections);
    };

    // Same functions above but for touch events
    const handleNodeTouchStart = useCallback((e: React.TouchEvent, id: string) => {
        setTouchDragNodeId(id);
    }, []);

    const handleCanvasTouchMove = useCallback((e: React.TouchEvent) => {
        if (e.cancelable) e.preventDefault();

        if (e.touches.length === 2) {
            if (pinchDistanceRef.current !== null) {
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                const currentDistance = Math.sqrt(dx * dx + dy * dy);
                
                // Scale change
                const distanceDelta = currentDistance - pinchDistanceRef.current;
                const scaleChange = distanceDelta * 0.005; 
                setScale(prev => Math.min(Math.max(prev + scaleChange, MIN_SCALE), MAX_SCALE));
                
                pinchDistanceRef.current = currentDistance;
            }
            return;
        } 

        // The user is panning the background canvas
        if (isPanning && lastTouchRef.current && e.touches.length === 1) {
            const touch = e.touches[0];
            const dx = touch.clientX - lastTouchRef.current.x;
            const dy = touch.clientY - lastTouchRef.current.y;
            
            setOffset(prev => ({
                x: prev.x + dx,
                y: prev.y + dy
            }));
            
            lastTouchRef.current = { x: touch.clientX, y: touch.clientY };
            return; 
        }

        // The user is dragging a card
        if (!touchDragNodeId || !canvasRef.current) return;

        const touch = e.touches[0];
        const rect = canvasRef.current.getBoundingClientRect();
        const x = (touch.clientX - rect.left - offset.x) / scale - 150; 
        const y = (touch.clientY - rect.top - offset.y) / scale - 50;

        setNodes(prev => prev.map(n => n.id === touchDragNodeId ? { ...n, x, y } : n));
    }, [isPanning, touchDragNodeId, offset, scale]);

    const handleCanvasTouchEnd = useCallback((e: React.TouchEvent) => {
        if (e.touches.length < 2) {
            pinchDistanceRef.current = null;
        }

        if (e.touches.length === 1) {
            // User lifted one finger but left the other down -> switch back to panning smoothly
            lastTouchRef.current = { 
                x: e.touches[0].clientX, 
                y: e.touches[0].clientY 
            };
        } else if (e.touches.length === 0) {
            // All fingers lifted
            setIsPanning(false);
            lastTouchRef.current = null;
        }

        if (!touchDragNodeId) return;
        
        saveHistory(nodes, connections);
        setTouchDragNodeId(null);
    }, [touchDragNodeId, nodes, connections, saveHistory]);

    // -- Canvas Dragging and Panning for touch devices --
    const handleCanvasTouchStart = useCallback((e: React.TouchEvent) => {
        if ((e.target as HTMLElement).id === 'canvas-grid' || (e.target as HTMLElement).closest('#canvas-grid')) {   
            if (e.touches.length === 2) {
                // Two fingers down -> Zoom in/out
                setIsPanning(false);
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                pinchDistanceRef.current = Math.sqrt(dx * dx + dy * dy);
                
            } else if (e.touches.length === 1) {
                // One finger down -> Panning
                setIsPanning(true);
                lastTouchRef.current = { 
                    x: e.touches[0].clientX, 
                    y: e.touches[0].clientY 
                };
            }
        }
    }, []);


    // --- Linking Logic ---
    const handleLinkClick = (id: string, type: string) => {
        if (!isLinking) {
            setIsLinking(id);
        } else {
            if (isLinking === id) {
                setIsLinking(null);
                return;
            }

            const sourceNode = nodes.find(n => n.id === isLinking);
            if (!sourceNode) return;

            const allowedTargets = VALID_CONNECTIONS[sourceNode.type];
            if (allowedTargets.includes(type as CardType)) {
                if (!connections.some(c => c.source === isLinking && c.target === id)) {
                    setConnections([...connections, {
                        id: Math.random().toString(36),
                        source: isLinking,
                        target: id
                    }]);
                    track(PipelineEvent.LINK_CREATED, {
                        sourceType: sourceNode.type,
                        targetType: type,
                    });
                }
            }
            // else {
            //     alert(`Invalid Connection! ${sourceNode.type} can only connect to: ${allowedTargets.join(', ')}`);
            // }
            setIsLinking(null);
        }
    };

    const deleteConnection = (connId: string) => {
        const updatedConnections = connections.filter(c => c.id !== connId);

        setConnections(updatedConnections);

        saveHistory(nodes, updatedConnections);

        track(PipelineEvent.LINK_DELETED);
    };

    // -- Chain of Thought Summaries Logic ---
    const handleAcceptSummary = async () => {
        setShowSummaryPrompt(false);
        setShowSummaryModal(true);

        const liveNodes = nodesRef.current || nodes;
        const distilled = distillPipelineForSummary(liveNodes, connections);

        if (distilled.nodes.length === 0) {
            setSummarySteps([]);
            setIsSummarizing(false);
            return;
        }

        const cacheKey = JSON.stringify(distilled);
        const cached = summaryCacheRef.current.get(cacheKey);
        if (cached) {
            setSummarySteps(cached);
            setIsSummarizing(false);
            return;
        }

        setSummarySteps([]);
        setIsSummarizing(true);

        try {
            const response = await summarizePipelineResults(liveNodes, connections, distilled);
            const steps: SummaryStep[] = response?.steps || [];
            setSummarySteps(steps);
            if (steps.length > 0) {
                summaryCacheRef.current.set(cacheKey, steps);
            }
        } catch (error) {
            console.error("Failed to generate pipeline summary:", error);
            setNotification({
                type: 'error',
                message: 'Failed to generate pipeline summary.',
                duration: 5000,
            });
        } finally {
            setIsSummarizing(false);
        }
    };

    // --- Execution Logic ---
    const runFromNode = async (nodeId: string) => {
        const node = nodes.find(n => n.id === nodeId);
        if (!node) return;

        killSwitchRef.current = false;
        abortControllerRef.current = new AbortController();

        setIsRunning(true);

        const runStartedAt = Date.now();
        let runStatus = 'completed';
        track(PipelineEvent.NODE_RUN_STARTED, { cardType: node.type });

        const updateStatus = (id: string, status: NodeData['status'], log: string, data?: any) => {
            setNodes(prev => prev.map(n => {
                if (n.id === id) {
                    const evaluatedData = typeof data === 'function' ? data(n.data) : data;
                    return { 
                        ...n, 
                        status, 
                        logs: [...n.logs, log],
                        data: evaluatedData ? { ...n.data, ...evaluatedData } : n.data 
                    };
                }
                return n;
            }));
        };

        try {
            if (node.type === 'VISUALIZATION') {
                const upstreamEdges = connections.filter(c => c.target === nodeId);
                let collectedIRs: any[] = [];
                
                upstreamEdges.forEach(edge => {
                    const unode = nodes.find(n => n.id === edge.source);
                    const ir = unode?.data?.payload?.irJson || unode?.data?.systemInfo?.ir;
                    if (ir) {
                        collectedIRs.push(JSON.parse(JSON.stringify(ir)));
                    }
                });

                if (collectedIRs.length > 0) {
                    updateStatus(nodeId, 'completed', `Stacked ${collectedIRs.length} snapshots!`, {
                        timelineIRs: collectedIRs,
                        payload: { irJson: collectedIRs[collectedIRs.length - 1] }
                    });
                } else {
                    updateStatus(nodeId, 'failed', 'No upstream IR data found.');
                    runStatus = 'failed';
                }
                return; 
            }

            // We need to provide the payload from the UPSTREAM node
            const upstreamConnection = connections.find(c => c.target === nodeId);
            const upstreamNode = nodes.find(n => n.id === upstreamConnection?.source);

            // SYSTEM_INPUT nodes don't persist a `data.payload`; their output
            // is synthesized from `data.systemName` + `data.repositories`. Build
            // that here so running a downstream card directly (without first
            // running the whole pipeline) still gets a valid SystemPayload.
            let payload: any;
            if (upstreamNode?.type === 'SYSTEM_INPUT') {
                const reposToProcess = upstreamNode.data.repositories;
                if (!upstreamNode.data.systemName || !reposToProcess || reposToProcess.length === 0) {
                    updateStatus(nodeId, 'failed', 'Upstream System Source needs a System Name and at least one repository.');
                    runStatus = 'failed';
                    return;
                }
                payload = {
                    type: 'SYSTEM_PAYLOAD',
                    systemName: upstreamNode.data.systemName,
                    repositories: reposToProcess,
                } as SystemPayload;
            } else {
                payload = upstreamNode?.data.payload || {};
            }

            // Execute the specific node logic
            await processNextNodes(upstreamNode?.id || '', payload, updateStatus, {
                signal: abortControllerRef.current.signal,
                killSwitch: killSwitchRef,
                requestedNodeId: nodeId
            });
        } catch (error: any) {
            if (error.name === 'AbortError') {
            updateStatus(nodeId, 'idle', 'Pipeline stopped by user.');
            runStatus = 'stopped';
            } else {
                updateStatus(nodeId, 'failed', error.message);
                runStatus = 'failed';
            }
        } finally {
            setIsRunning(false);
            track(PipelineEvent.NODE_RUN_COMPLETED, {
                cardType: node.type,
                status: runStatus,
                durationMs: Date.now() - runStartedAt,
            });
        }
    };

    const runPipeline = async () => {
        // Execution ID setting for tracking multiple runs in the same session
        const currentRun = runCounterRef.current++;
        setPipelineRunId(`${sessionName}-run-${currentRun}`);

        setIsRunning(true);
        const runStartedAt = Date.now();
        let runStatus = 'completed';
        
        track(PipelineEvent.RUN_STARTED, {
            nodeCount: nodes.length,
            connectionCount: connections.length,
        });
        // Reset logs but keep data
        const updatedNodes = nodes.map(n => ({ ...n, status: 'idle' as const, logs: [] }));
        setNodes(updatedNodes);

        const updateStatus = (id: string, status: any, log?: string, dataUpdate?: any) => {
            setNodes(prev => prev.map(n => {
                if (n.id === id) {
                    const evaluatedData = typeof dataUpdate === 'function' ? dataUpdate(n.data) : dataUpdate;
                    return {
                        ...n,
                        status: status,
                        logs: log ? [...n.logs, log] : n.logs,
                        data: evaluatedData ? { ...n.data, ...evaluatedData } : n.data
                    };
                }
                return n;
            }));
        };

        try {
            // Find Start Nodes
            const inputNodes = nodes.filter(n => n.type === 'SYSTEM_INPUT' || n.type === 'UPLOAD_IR');
            
            for (const node of inputNodes) {
                updateStatus(node.id, 'running', 'Starting input processing...');
                let payload: any | null = null;
                
                // 1. EXECUTE INPUT NODES
                if (node.type === 'SYSTEM_INPUT') {
                    const reposToProcess = node.data.repositories;
                    
                    if (!node.data.systemName || !reposToProcess || reposToProcess.length === 0) {
                        updateStatus(node.id, 'failed', 'System Name and at least one Repository URL are required.');
                        continue;
                    }
                    
                    // Package up the repo details and pass them downstream!
                    payload = {
                        type: 'SYSTEM_PAYLOAD',
                        systemName: node.data.systemName,
                        repositories: reposToProcess
                    } as SystemPayload;
                    
                    updateStatus(node.id, 'completed', 'System source ready.', { payload });
                }
                else if (node.type === 'UPLOAD_IR') {
                    if (!node.data.payload?.irJson) {
                        updateStatus(node.id, 'failed', 'No File Uploaded');
                        continue;
                    }
                    // For uploaded files, we default the metadata if not present (handled in Upload IR card)
                    payload = {
                        irJson: node.data.payload.irJson,
                        metadata: node.data.payload.metadata || [{
                            systemName: "Uploaded System",
                            repoUrl: "Local Upload",
                            branch: "master",
                            commitId: "HEAD"
                        }]
                    };
                    updateStatus(node.id, 'completed', 'File ready.', { payload });
                }

                // 2. PROPAGATE
                if (payload) {
                    await processNextNodes(node.id, payload, updateStatus);
                }
            }

        } catch (e: any) {
            console.error(e);
            runStatus = e?.name === 'AbortError' ? 'stopped' : 'failed';
            alert("Pipeline Error: " + e.message);
        } finally {
            setIsRunning(false);
            track(PipelineEvent.RUN_COMPLETED, {
                nodeCount: nodes.length,
                connectionCount: connections.length,
                status: runStatus,
                durationMs: Date.now() - runStartedAt,
            });

            // Triggering the summary prompt only when 'completed', not otherwise.
            if (runStatus === 'completed') {
                setShowSummaryPrompt(true);
            }
        }
    };

    // processNextNodes accepts 'any' because it handles both PipelinePayload (IR) and Verification Packages
    const processNextNodes = async (
        sourceId: string, 
        payload: any, 
        updateStatus: Function,
        options?: { signal: AbortSignal, killSwitch: React.MutableRefObject<boolean>, requestedNodeId?: string }
    ) => {
        const outgoing = connections.filter(c => c.source === sourceId);
        
        for (const conn of outgoing) {
            if (options?.killSwitch?.current) {
                console.log("Pipeline execution halted by user.");
                break; 
            }

            const targetNode = nodes.find(n => n.id === conn.target);
            if (!targetNode) continue;

            updateStatus(targetNode.id, 'running', `Receiving data...`);
            
            try {
                const liveInputs = (nodesRef.current || nodes).filter(n =>
                    connections.some(c => c.source === n.id && c.target === targetNode.id));
                
                // These stages save the payload on their card and never read componentPayload, so leave it out.
                const stagePayload = payload && { ...payload };
                if (stagePayload) delete stagePayload.componentPayload;

                const javascript = await runJavaScriptStage(targetNode.type, stagePayload, {
                    ...targetNode.data,
                    javascriptComparisonInputs: liveInputs.map(n => ({ id: n.id, type: n.type, status: n.status, position: { y: n.y }, data: n.data }))
                },
                    (service, path, body) => postJavaScriptStage(service, path, body, options?.signal));
                
                if (javascript) {
                    updateStatus(targetNode.id, javascript.waiting ? 'running' : 'completed', javascript.message, javascript.data);
                    if (javascript.waiting) continue;
                    await processNextNodes(targetNode.id, javascript.payload, updateStatus, options);
                    
                    continue;
                }

                // These steps use the reviewed selection and can make LLM calls, so only their own button
                // starts them. The JavaScript stages above don't call an LLM, so they still run automatically.
                if ((targetNode.type === 'PROMPT_GENERATE' || targetNode.type === 'TEST_GENERATE')
                    && options?.requestedNodeId !== targetNode.id) {
                    updateStatus(targetNode.id, 'idle', 'Ready. Review the previous card, then start this step.');
                    continue;
                }

                if (targetNode.type === 'MULTI_REPO') {
                    if (payload.type !== 'SYSTEM_PAYLOAD') throw new Error("Expected System Source");
                    const sysPayload = payload as SystemPayload;

                    // 1. Check if we already have a generated IR for this exact repository set
                    const existingPayload = targetNode.data.payload as PipelinePayload | undefined;

                    const isCached = existingPayload?.irJson && existingPayload?.metadata && 
                        sysPayload.repositories.length === existingPayload.metadata.length &&
                        sysPayload.repositories.every(currentRepo => 
                            existingPayload.metadata!.some(cachedRepo => 
                                (currentRepo.repoUrl || "") === cachedRepo.repoUrl &&
                                (currentRepo.branch || "master") === cachedRepo.branch &&
                                (currentRepo.commitId || "HEAD") === cachedRepo.commitId &&
                                (currentRepo.language || 'java') === (cachedRepo.language || 'java') &&
                                (currentRepo.componentKind || 'backend') === (cachedRepo.componentKind || 'backend')
                            )
                        );

                    if (isCached) {
                        updateStatus(targetNode.id, 'completed', 'Using cached IR...', { payload: existingPayload });
                        await processNextNodes(targetNode.id, existingPayload, updateStatus, options);
                        
                        continue; 
                    }

                    const input: RepositoryInput = {
                        systemName: sysPayload.systemName,
                        systemRepositories: sysPayload.repositories.map(repo => ({
                            repoBranchPair: { repositoryURL: canonicalizeGithubUrl(repo.repoUrl), branchName: repo.branch || "master" },
                            commitID: repo.commitId || undefined,
                            language: repo.language || 'java',
                            componentKind: ['javascript', 'typescript'].includes(repo.language || '') ? (repo.componentKind || 'backend') : undefined
                        }))
                    };

                    updateStatus(targetNode.id, 'running', 'Generating Base IR...');
                    const ir = await fetchIRFromRepo(input, { signal: options?.signal });
                    
                    const nextPayload: PipelinePayload = {
                        irJson: ir,
                        systemName: sysPayload.systemName,
                        metadata: sysPayload.repositories.map(repo => ({
                            repoUrl: repo.repoUrl || "",
                            branch: repo.branch || "master",
                            commitId: repo.commitId || "HEAD",
                            language: repo.language,
                            componentKind: repo.componentKind
                        }))
                    };
                    updateStatus(targetNode.id, 'completed', 'IR generated.', { payload: nextPayload });
                    await processNextNodes(targetNode.id, nextPayload, updateStatus, options);
                }

                else if (targetNode.type === 'COMPONENT_GENERATE') {
                    if (payload.type !== 'SYSTEM_PAYLOAD') throw new Error("Expected System Source");
                    const sysPayload = payload as SystemPayload;

                    const rolesToProcess = targetNode.data.rolePriorities || [{ role: 'ROLE_ADMIN', priority: 1 }, { role: 'ROLE_USER', priority: 10 }];
                    const rolePriorityMap: Record<string, number> = {};
                    rolesToProcess.forEach(r => { if (r.role) rolePriorityMap[r.role] = r.priority; });

                    const reqBody = {
                        systemName: sysPayload.systemName,
                        systemRepositories: sysPayload.repositories.map(repo => ({
                            repoBranchPair: { repositoryURL: repo.repoUrl, branchName: repo.branch || "master" },
                            commitID: repo.commitId || undefined,
                            language: repo.language || 'java',
                            componentKind: ['javascript', 'typescript'].includes(repo.language || '') ? (repo.componentKind || 'backend') : undefined
                        })),
                        rolePriority: rolePriorityMap,
                        defaultRolePriority: 50
                    };

                    updateStatus(targetNode.id, 'running', 'Calling Component API...');
                    
                    // Retrieves the components and endpoints
                    const rawResponse = await createComponent(reqBody, { signal: options?.signal });
                    const generatedComponents = {
                        id: rawResponse.id,
                        componentIndex: decompressPayload(rawResponse.componentIndex),
                        endpointIndex: decompressPayload(rawResponse.endpointIndex)
                    };

                    // Retrieves the authorization vectors
                    const scopeUnsupported = unsupportedDownstreamReason({ 
                        irJson: generatedComponents, 
                        metadata: sysPayload.repositories 
                        });

                    const authorizationUnsupported = Boolean(scopeUnsupported) || rawResponse.analysisCapabilities?.authorization === 'unsupported'
                        || generatedComponents.endpointIndex?.metadata?.analysisCapabilities?.authorization === 'unsupported'
                        || generatedComponents.componentIndex?.metadata?.analysisCapabilities?.authorization === 'unsupported';
                    
                    const securityReport = generatedComponents.componentIndex?.javascriptExtraction?.securityAnalysis;
                    const authVectors = scopeUnsupported ? null : securityReport
                        ? await postJavaScriptStage('VECTOR', '/vectors/javascript', { report: securityReport, expectedPolicy: targetNode.data.expectedPolicy }, options?.signal)
                        : authorizationUnsupported ? null : await generateAuthVectors(generatedComponents.id, { signal: options?.signal });

                    const nextPayload: PipelinePayload = {
                        irJson: generatedComponents,
                        systemName: sysPayload.systemName,
                        metadata: sysPayload.repositories.map(repo => ({
                            repoUrl: repo.repoUrl || "",
                            branch: repo.branch || "master",
                            commitId: repo.commitId || "HEAD",
                            language: repo.language,
                            componentKind: repo.componentKind
                        })),
                        additional: authVectors
                    };

                    updateStatus(targetNode.id, 'completed', scopeUnsupported
                        ? 'Components generated. Whole-system authorization is unsupported for this source scope.'
                        : securityReport ? 'Components and scoped JavaScript policy evidence generated.'
                        : authorizationUnsupported ? 'Components generated. Authorization is unsupported for this source scope.' : 'Components generated.', { payload: nextPayload });
                    await processNextNodes(targetNode.id, nextPayload, updateStatus, options);
                }

                else if (targetNode.type === 'COMPONENT_HOLDER') {
                    // Type Guard: Expects payload from COMPONENT_GENERATE
                    const incomingPayload = payload as PipelinePayload;
                    if (!incomingPayload.irJson) throw new Error("Invalid input: Expected Component JSON");

                    const rawJson = incomingPayload.irJson;
                    
                    // Safely extract the data based on the sample.json structure
                    const extractedId = rawJson.id || "Unknown ID";
                    const endpointsData = rawJson.endpointIndex?.endpoints || rawJson.endpoints || {};
                    const componentsData = rawJson.componentIndex?.components || rawJson.components || {};

                    // Extracting the authorization vectors if they exist
                    const authVectors = incomingPayload.additional;
                    
                    const compPayload: ComponentPayload = {
                        id: extractedId,
                        authvecid: authVectors?._id || authVectors?.policyId || '',
                        endpoints: endpointsData,
                        components: componentsData
                    };

                    updateStatus(targetNode.id, 'completed', 'Components Stored.', { componentPayload: compPayload });
                    
                    await processNextNodes(targetNode.id, { ...incomingPayload, componentPayload: compPayload }, updateStatus, options);
                }

                else if (targetNode.type === 'IR_HOLDER') {
                    // Type Guard: Expects IR
                    const irPayload = payload as PipelinePayload;
                    if (!irPayload.irJson) throw new Error("Invalid input: Expected IR JSON");

                    updateStatus(targetNode.id, 'completed', 'IR Stored.', { payload: irPayload });
                    await processNextNodes(targetNode.id, irPayload, updateStatus, options);
                } 

                else if (targetNode.type === 'TEST_EXECUTOR') {
                    const generatedTests = payload?.testSuitePayload?.tests;

                    if (!generatedTests || generatedTests.length === 0) {
                        throw new Error("No tests found to execute. Please ensure the 'Test Generation' step ran successfully.");
                    }

                    updateStatus(
                        targetNode.id, 
                        'completed', 
                        `Received ${generatedTests.length} tests. Ready for execution.`, 
                        { 
                            tests: generatedTests,
                            executionStarted: false,
                            testExecutionSummary: undefined,
                        }
                    );
                } 

                else if (targetNode.type === 'FORMAL_VERIFY') {
                    // Type Guard: Expects IR
                    const irPayload = payload as PipelinePayload;
                    if (!irPayload.irJson) throw new Error("No IR Data received");
                    

                    const input: VerificationInput = {
                        systemName: irPayload.systemName,
                        repos: irPayload.metadata.map(repo => ({
                            repoURL: repo.repoUrl || "",
                            branch: repo.branch || "master",
                            commitId: repo.commitId || "HEAD"
                        })),
                        ir_id: irPayload.irJson['id'],
                    }

                    updateStatus(targetNode.id, 'running', 'Verifying...');
                    const result = await verifySystem(input, { signal: options?.signal });
                    
                    updateStatus(targetNode.id, 'completed', 'Verification Done.', { verificationResult: result });
                    
                    // Bundle the result with the system info needed for visualization
                    const downstreamPackage = {
                        result: result,
                        systemInfo: {
                            systemName: irPayload.systemName,
                            ir: irPayload.irJson
                        }
                    };

                    // PASS RESULT DOWNSTREAM
                    await processNextNodes(targetNode.id, downstreamPackage, updateStatus, options); 
                }

                else if (targetNode.type === 'SCENARIO_GENERATE') {
                    // 1. Look back up the graph to find the connected COMPONENT_HOLDER
                    const componentHolderNode = nodes.find(n => 
                        n.type === 'COMPONENT_HOLDER' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    // 2. Look back up the graph to find the connected FORMAL_VERIFY (if any)
                    const formalVerifyNode = nodes.find(n => 
                        n.type === 'FORMAL_VERIFY' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    // 3. Look back up the graph to find the connected CHANGE_IMPACT (if any)
                    const changeNode = nodes.find(n => 
                        n.type === 'CHANGE_IMPACT' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    // Canvas state from this run may not have rendered yet, so use the result passed by the holder.
                    const componentPayload = payload?.componentPayload ?? componentHolderNode?.data.componentPayload;
                    const endpoints = componentPayload?.endpoints;
                    
                    if (!endpoints) {
                        throw new Error("No endpoints found. Please connect a COMPONENT HOLDER to this card and ensure it has run.");
                    }

                    // --- FILTERING LOGIC ---
                    let endpointsToProcess = Object.entries(endpoints);
                    const suggestions = formalVerifyNode?.data.verificationResult?.suggestions;

                    // Filter 1: If Formal Verify is connected and has results, filter the endpoints
                    if (suggestions && suggestions.length > 0) {
                        const allowedSignatures = new Set(suggestions.map((s: any) => s.id));

                        endpointsToProcess = endpointsToProcess.filter(([id, ep]: [string, any]) => {
                            const signature = `${ep.physicalServiceName}.${ep.controllerClass}.${ep.methodName}`;
                            return allowedSignatures.has(signature);
                        });
                    }

                    let targetedServices: string[] | undefined = undefined;
                    if (changeNode) {
                        if (changeNode.status !== 'completed') {
                            updateStatus(targetNode.id, 'running', 'Awaiting Changes...');
                            return;
                        }
                        
                        targetedServices = changeNode.data.targetedServices;
                        if (targetedServices && targetedServices.length > 0) {
                            endpointsToProcess = endpointsToProcess.filter(([id, ep]: [string, any]) => {
                                return targetedServices!.includes(ep.serviceName); 
                            });
                        }
                    }

                    // Setting up status messages
                    let statusMsg = `Generating scenarios for ${endpointsToProcess.length} endpoints`;
                    if (targetedServices) statusMsg += ` (Regression Testing)`;
                    if (suggestions && suggestions.length > 0) statusMsg += ` (FV Filtered)`;
                    updateStatus(targetNode.id, 'running', statusMsg + '...');

                    // Actually retrueving the scnarios from the API
                    const indexId = componentPayload?.id;
                    const authVecId = componentPayload?.authvecid;

                    if (!authVecId) {
                        throw new Error("Authorization scenarios are unavailable: this component analysis has no supported authorization-policy vectors.");
                    }

                    let scenarioJson = await generateScenarios(indexId, authVecId, { signal: options?.signal });

                    const scenarios: any[] = [];

                    // Loop over the filtered array
                    for (const [id, ep] of endpointsToProcess) {
                        let scenario_id = `scn_${id}`;
                        const scenario = scenarioJson.scenarios.find((s: any) => s.scenario_id === scenario_id);
                        if (scenario) { 
                            scenarios.push(scenario);
                        }
                    }

                    const scenarioPayload: ScenarioPayload = { 
                        vectorId: `vector_${Date.now()}`,
                        scenarios: scenarios
                    };
                    
                    updateStatus(targetNode.id, 'completed', `Generated ${scenarios.length} scenarios.`, {
                        scenarioPayload,
                        selectedScenarios: scenarios.map(s => s.scenario_id),
                        targetedServices
                    });

                    await processNextNodes(targetNode.id, { ...payload, scenarioPayload }, updateStatus, options);
                }

                else if (targetNode.type === 'TEST_GENERATE') {
                    // Find upstream prompt node
                    const promptNode = nodes.find(n => 
                        n.type === 'PROMPT_GENERATE' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    const prompts = promptNode?.data.promptPayload?.prompts;

                    if (!prompts || prompts.length === 0) {
                        throw new Error("No prompts available. Please generate prompts first.");
                    }

                    const selectedLlm = targetNode.data.selectedLlm || 'gpt-5-mini'; 
                    updateStatus(targetNode.id, 'running', `Sending ${prompts.length} prompts to ${selectedLlm}...`);

                    const data = await generateTestSuites(selectedLlm, prompts, { signal: options?.signal });

                    const generated = data?.generated ?? data?.tests?.length ?? 0;
                    const failed = data?.failed ?? 0;

                    if (generated === 0 && failed > 0) {
                        // Halt: nothing usable downstream. Store the payload first so the
                        // card can still show the aggregated error breakdown.
                        updateStatus(targetNode.id, 'failed', undefined, { testSuitePayload: data });
                        throw new Error(`All ${failed} test generations failed. ${data?.errors?.[0]?.error ?? 'Unknown error'}`);
                    }

                    updateStatus(
                        targetNode.id,
                        'completed',
                        failed > 0
                            ? `Generated ${generated} tests, ${failed} failed.`
                            : 'Test Suite Generated Successfully.',
                        { testSuitePayload: data }
                    );

                    await processNextNodes(targetNode.id, { ...payload, testSuitePayload: data }, updateStatus, options);
                }

                else if (targetNode.type === 'PROMPT_GENERATE') {
                    const scenarioNode = nodes.find(n => 
                        n.type === 'SCENARIO_GENERATE' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    const selectedIds = scenarioNode?.data.selectedScenarios || [];
                    const targetLanguage = targetNode.data.language || 'java';

                    if (selectedIds.length === 0) {
                        throw new Error("No scenarios selected. Please check scenarios in the previous card.");
                    }

                    updateStatus(targetNode.id, 'running', `Generating prompts for ${selectedIds.length} scenarios...`);

                    const data = await generatePrompts(selectedIds, targetLanguage, { signal: options?.signal }); // Assuming { prompts: [...] }
                    
                    updateStatus(targetNode.id, 'completed', 'Prompts Generated Successfully.', { 
                        promptPayload: data 
                    });

                    await processNextNodes(targetNode.id, { ...payload, promptPayload: data }, updateStatus, options);
                }

                else if (targetNode.type === 'VISUALIZATION') {
                    // 1. Look at the FRESH payload passed directly from the node that just triggered this
                    const incomingIr = (payload as any)?.irJson;
                    const incomingSystemName = (payload as any)?.systemName;

                    // 2. Look up the graph for settled state (nodes that finished previously)
                    const irNode = nodes.find(n => n.type === 'IR_HOLDER' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );
                    const systemInputNode = nodes.find(n => 
                        n.type === 'SYSTEM_INPUT' && 
                        connections.some(c => c.source === n.id && c.target === targetNode.id)
                    );

                    const graphIrPayload = irNode?.data?.payload;
                    const graphSystemPayload = systemInputNode?.data?.payload as SystemPayload | undefined;

                    // 3. Merge them! Prefer the fresh incoming payload, fallback to graph state
                    const actualIrJson = incomingIr || graphIrPayload?.irJson;
                    const actualSystemName = incomingSystemName || graphSystemPayload?.systemName;

                    let finalIrJson: any = null;
                    let statusMessage = '';

                    if (actualIrJson) {
                        // Priority 1: Use IR from IR Holder (either fresh or from state)
                        finalIrJson = { ...actualIrJson };
                        statusMessage = 'Primary IR loaded.';

                        if (actualSystemName) {
                            finalIrJson.name = actualSystemName;
                            statusMessage = `Primary IR loaded. History linked for ${finalIrJson.name}`;
                        }
                    } 
                    else if (actualSystemName) {
                        // Priority 2: Fetching using system name (either fresh or from state)
                        finalIrJson = {
                            name: actualSystemName,
                            commitID: "historic-fetch-only-" + Date.now(),
                            microservices: []
                        };
                        statusMessage = `Fetched IR History.`;
                    } 
                    else {
                        throw new Error("Missing input data.");
                    }

                    const vizPayload: PipelinePayload = {
                        ...(payload as PipelinePayload || {}),
                        irJson: finalIrJson
                    };

                    updateStatus(targetNode.id, 'completed', statusMessage, (latestData: any) => {
                        const existingArray = latestData?.timelineIRs || [];
                        return {
                            payload: vizPayload,
                            timelineIRs: [...existingArray, JSON.parse(JSON.stringify(finalIrJson))]
                        };
                    });

                    // Old logic without historic data fetching.
                    // const irPayload = payload as PipelinePayload;
                    // if(!irPayload.irJson) throw new Error("Invalid input for Visualization");
                    // updateStatus(targetNode.id, 'completed', 'Ready to Visualize.', { payload: irPayload });
                }

                else if (targetNode.type === 'AEGIS') {
                    const irPayload = payload as PipelinePayload;
                    
                    if (!irPayload.irJson?.id) 
                        throw new Error('Aegis requires a saved IR identity. Save the source IR before analysis.');
                    
                    const sourceReport = securityReportFromPayload(payload);
                    const javascript = Boolean(sourceReport) || sourceLanguages(payload).some(language => ['javascript', 'typescript'].includes(language));
                    
                    if (javascript && !['partial', 'complete'].includes(sourceReport?.status))
                        throw new Error('This saved IR has no source-bound Express security evidence. Regenerate it with the JavaScript source-security extractor.');
                    
                    updateStatus(targetNode.id, 'running', 'Analyzing saved source evidence...');
                   
                    const enginePayload = {
                        branch: irPayload.metadata?.[0]?.branch,
                        repoUrl: irPayload.metadata?.[0]?.repoUrl,
                        ir_id: irPayload.irJson.id
                    };

                    const response = await analyzeAegis(enginePayload, { signal: options?.signal });
                    if (options?.killSwitch?.current) return;

                    if (response?.ir_id !== undefined && String(response.ir_id) !== String(enginePayload.ir_id))
                        throw new Error('Aegis returned evidence for a different saved IR identity.');
                    
                    if (response.status === 'unsupported')
                        throw new Error(response.reason || 'Security analysis is unsupported for this input.');
                    
                    if (javascript && (response.analysis !== 'javascript-express-static-security' || !['partial', 'complete'].includes(response.status)))
                        throw new Error('Aegis did not return the expected JavaScript source-security evidence.');
                    
                    if (!['success', 'partial', 'complete'].includes(response.status) && !response.ok)
                        throw new Error(`Engine Status: ${response.status || 'unknown'}`);
                    
                    const expressReport = response.analysis === 'javascript-express-static-security' ? response : undefined;
                    const next = { ...irPayload, ...(expressReport ? { javascriptReport: sourceReport, securityReport: expressReport } : { aegisResult: response }) };
                    
                    updateStatus(targetNode.id, 'completed', expressReport
                        ? `Express source-security analysis: ${response.status}.`
                        : 'Analysis complete. Click to view.', { payload: next, securityReport: expressReport });
                    
                    setNotification({ type: 'success', message: 'Aegis analysis complete.', duration: 5000 });
                    
                    await processNextNodes(targetNode.id, next, updateStatus, options);
                }

                else if (targetNode.type === 'FORMAL_VIZ') {
                    // Use the deadlock fix to safely get state
                    setTimeout(() => {
                        if (options?.killSwitch?.current) return;

                        const liveNodes = nodesRef.current || nodes;
                        
                        const verifyNode = liveNodes.find(n => n.type === 'FORMAL_VERIFY' && connections.some(c => c.source === n.id && c.target === targetNode.id));
                        const regressionNode = liveNodes.find(n => n.type === 'SECURITY_REGRESSION' && connections.some(c => c.source === n.id && c.target === targetNode.id));

                        if (!verifyNode) {
                            updateStatus(targetNode.id, 'failed', "Please connect a Formal Verify base card.");
                            return;
                        }

                        const regressionStillRunning = regressionNode && regressionNode.status !== 'completed' && !payload?.regressionPayload;

                        if (verifyNode.status !== 'completed' || regressionStillRunning) {
                            updateStatus(targetNode.id, 'running', 'Awaiting upstream completion...');
                            return;
                        }

                        let systemInfo = verifyNode.data.systemInfo;

                        if (!systemInfo || !systemInfo.ir) {
                            let rawIr = null;
                            let sysName = "default-system";

                            const verifyParentConn = connections.find(c => c.target === verifyNode.id);
                            if (verifyParentConn) {
                                const parentNode = liveNodes.find(n => n.id === verifyParentConn.source);
                                if (parentNode && parentNode.data.payload) {
                                    rawIr = parentNode.data.payload.irJson || parentNode.data.payload;
                                    sysName = parentNode.data.payload.systemName || sysName;
                                }
                            }

                            if (!rawIr) {
                                const baseNode = liveNodes.find(n => (n.type === 'MULTI_REPO' || n.type === 'IR_HOLDER' || n.type === 'COMPONENT_GENERATE' || n.type === 'COMPONENT_HOLDER') && connections.some(c => c.source === n.id && c.target === targetNode.id));
                                if (baseNode && baseNode.data.payload) {
                                    rawIr = baseNode.data.payload.irJson || baseNode.data.payload;
                                    sysName = baseNode.data.payload.systemName || sysName;
                                }
                            }

                            if (rawIr) {
                                systemInfo = {
                                    systemName: sysName,
                                    ir: rawIr
                                };
                            }
                        }

                        updateStatus(targetNode.id, 'completed', regressionNode ? 'Ready for Diff Visualization' : 'Ready for Visualization', { 
                            verificationResult: verifyNode.data.verificationResult,
                            systemInfo: systemInfo, 
                            regressionPayload: regressionNode?.data.regressionPayload
                        });
                    }, 50);
                }

                else if (targetNode.type === 'VERIFICATION_COMPARISON') {
                    setTimeout(async () => {
                        if (options?.killSwitch?.current) return;

                        const liveNodes = nodesRef.current || nodes;

                        const verifyNode = liveNodes.find(n => n.type === 'FORMAL_VERIFY' 
                            && connections.some(c => c.source === n.id && c.target === targetNode.id));
                        
                            const scenarioNode = liveNodes.find(n => n.type === 'SCENARIO_GENERATE' 
                            && connections.some(c => c.source === n.id && c.target === targetNode.id));

                        if (!verifyNode || !scenarioNode) {
                            updateStatus(targetNode.id, 'failed', "Link BOTH 'Formal Verification' and 'Scenario Generation' cards.");
                            return;
                        }

                        if (verifyNode.status !== 'completed' || scenarioNode.status !== 'completed') {
                            updateStatus(targetNode.id, 'running', 'Awaiting upstream completion...');
                            return;
                        }

                        if (!['SAT', 'UNSAT'].includes(verifyNode.data.verificationResult?.status || '')) {
                            updateStatus(targetNode.id, 'failed', 'Comparison unavailable: authorization policy verification is unsupported or unknown.', { comparisonResult: undefined });
                            return;
                        }

                        updateStatus(targetNode.id, 'running', 'Calculating Statistics...');

                        try {
                            const suggestions = verifyNode.data.verificationResult?.suggestions || [];
                            const allScenarios = scenarioNode.data.scenarioPayload?.scenarios || [];

                            const inconsistentScenarios = allScenarios.filter((s: any) => 
                                s.policy_inconsistencies && s.policy_inconsistencies.length > 0
                            );

                            const mappedSuggestions = suggestions.filter((sug: any) => {
                                return inconsistentScenarios.some((s: any) => {
                                    const scenarioSignature = `${s.method} ${s.endpoint}`;
                                    return sug.endpoint_name === scenarioSignature;
                                });
                            });

                            const stats = {
                                totalSuggestions: suggestions.length,
                                totalScenarios: inconsistentScenarios.length, 
                                mappedCoverage: mappedSuggestions.length,
                                inconsistencyRate: suggestions.length > 0 ? (mappedSuggestions.length / suggestions.length) * 100 : 0
                            };

                            updateStatus(targetNode.id, 'completed', 'Comparison Generated.', { comparisonResult: stats });

                            await processNextNodes(targetNode.id, { ...payload, comparisonResult: stats }, updateStatus, options);

                        } catch (error: any) {
                            updateStatus(targetNode.id, 'failed', error.message || "Failed to calculate comparison statistics.");
                        }
                    }, 50);
                }

                else if (targetNode.type === 'CHANGE_IMPACT') {
                    setTimeout(async () => {
                        if (options?.killSwitch?.current) return;

                        const liveNodes = nodesRef.current || nodes;

                        const baseNode = liveNodes.find(n => (n.type === 'MULTI_REPO' || n.type === 'IR_HOLDER') 
                            && connections.some(c => c.source === n.id && c.target === targetNode.id));
                        
                        const targetInputNode = liveNodes.find(n => n.type === 'SYSTEM_INPUT' 
                            && connections.some(c => c.source === n.id && c.target === targetNode.id));

                        if (!baseNode || !targetInputNode) {
                            updateStatus(targetNode.id, 'failed', "Missing Inputs: Please connect a Base IR (Generate IR / IR Holder) AND a Target Commit (System Source) to calculate Delta.");
                            return;
                        }

                        // Checking if IR generation is complete
                        if (baseNode.status !== 'completed' || !baseNode.data.payload) {
                            updateStatus(targetNode.id, 'running', 'Awaiting Base IR completion...');
                            return;
                        }
                        
                        // Checking if the comparator details are available
                        if (targetInputNode.status !== 'completed' || !targetInputNode.data.repositories || targetInputNode.data.repositories.length === 0) {
                            updateStatus(targetNode.id, 'running', 'Retrieving comparator details...');
                            return;
                        }

                        updateStatus(targetNode.id, 'running', 'Analyzing Codebase Delta...');

                        try {
                            const baseMeta = baseNode.data.payload.metadata || [];
                            const targetMeta = targetInputNode.data.repositories || [];
                            const systemName = baseNode.data.payload.systemName || targetInputNode.data.systemName || "train-ticket";

                            const deltaInput = {
                                id: baseNode.data.payload.irJson?.id || "delta-req",
                                systemName: systemName,
                                systemRepositories: baseMeta.map((m: any) => ({
                                    repoBranchPair: { repositoryURL: m.repoUrl, branchName: m.branch },
                                    commitID: m.commitId, language: m.language || 'java', componentKind: m.componentKind
                                })),
                                comparingRepositories: targetMeta.map((m: any) => ({
                                    repoBranchPair: { repositoryURL: m.repoUrl, branchName: m.branch },
                                    commitID: m.commitId, language: m.language || 'java', componentKind: m.componentKind
                                }))
                            };

                            const result = await fetchChangeImpact(deltaInput, { signal: options?.signal });

                            const changes = result.changes || [];
                            const affectedSet = new Set<string>();
                            changes.forEach((c: any) => {
                                const parts = c.path.split('/');
                                if (parts.length > 1 && parts[1].startsWith('ts-')) {
                                    affectedSet.add(parts[1]);
                                } else if (parts.length > 2 && parts[2].startsWith('ts-')) {
                                    affectedSet.add(parts[2]);
                                }
                            });

                            updateStatus(targetNode.id, 'completed', 'Impact Analysis Complete.', {
                                changeImpactPayload: result,
                                ...(result.analysis === 'javascript-system-change' ? { javascriptAnalysis: result } : {}),
                                targetedServices: Array.from(affectedSet) 
                            });
                            
                            // Trigger downstream cards now that this is complete
                            await processNextNodes(targetNode.id, { ...payload, changeImpactPayload: result }, updateStatus, options);
                        } catch (error: any) {
                            // Deliberatly ignoring this message.
                            if(error.message !== 'Delta API error') 
                                updateStatus(targetNode.id, 'failed', error.message);
                        }
                    }, 50);
                }
                
                else if (targetNode.type === 'SECURITY_REGRESSION') {
                    setTimeout(async () => {
                        if (options?.killSwitch?.current) return;

                        const liveNodes = nodesRef.current || nodes;

                        const fvNodes = liveNodes.filter(n => 
                            n.type === 'FORMAL_VERIFY' && 
                            connections.some(c => c.source === n.id && c.target === targetNode.id)
                        );

                        if (fvNodes.length !== 2) return;

                        const [baseNode, prNode] = fvNodes.sort((a, b) => a.y - b.y);

                        const baseResult = baseNode.data.verificationResult;
                        const prResult = prNode.data.verificationResult;

                        // If still missing after the flush, one is genuinely still running
                        if (!baseResult || !prResult) {
                            updateStatus(targetNode.id, 'running', 'Awaiting both Verifications to finish...');
                            return;
                        }

                        if (![baseResult.status, prResult.status].every(status => status === 'SAT' || status === 'UNSAT')) {
                            updateStatus(targetNode.id, 'failed', 'Security drift is unavailable: both revisions require supported authorization verification.', { regressionPayload: undefined });
                            return;
                        }

                        updateStatus(targetNode.id, 'running', 'Calculating Security Drift...');

                        try {
                            const baseSugs = baseResult.suggestions || [];
                            const targetSugs = prResult.suggestions || [];

                            // Extremely safe Array diffing to prevent infinite loops
                            const persistent = baseSugs.filter((b: any) => targetSugs.some((t: any) => t.id === b.id));
                            const resolved = baseSugs.filter((b: any) => !targetSugs.some((t: any) => t.id === b.id));
                            const introduced = targetSugs.filter((t: any) => !baseSugs.some((b: any) => b.id === t.id));

                            const regressionPayload = {
                                baseCount: baseSugs.length,
                                targetCount: targetSugs.length,
                                resolved,
                                introduced,
                                persistent
                            };

                            updateStatus(targetNode.id, 'completed', `Found ${introduced.length} regressions.`, { 
                                regressionPayload 
                            });
                            await processNextNodes(targetNode.id, { ...payload, regressionPayload }, updateStatus, options);
                        } catch (error: any) {
                            updateStatus(targetNode.id, 'failed', error.message || "Failed to calculate drift.");
                        }
                    }, 50);
                }

            } catch (err: any) {
                if (err.name === 'AbortError') {
                    updateStatus(targetNode.id, 'idle', 'Pipeline stopped by user.');
                } else {
                    updateStatus(targetNode.id, 'failed', `Error: ${err.message}`);
                }
            }
        }
    };

    const stopPipeline = useCallback(() => {
            killSwitchRef.current = true;
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
            setIsRunning(false);
            track(PipelineEvent.RUN_STOPPED);
        }, []);

    // --- Renderers ---
    const renderCardContent = (node: NodeData) => {
        if (node.data.javascriptAnalysis) 
            return <JavaScriptAnalysisCard node={node} updateNodeData={updateNodeData} />;
        switch (node.type) {
            case 'SYSTEM_INPUT': return <SystemInputCard node={node} updateNodeData={updateNodeData} />;
            case 'MULTI_REPO': return <IRGenerationCard node={node} />;
            case 'COMPONENT_GENERATE': return <ComponentGenerateCard node={node} updateNodeData={updateNodeData} />;
            case 'COMPONENT_HOLDER': return <ComponentHolderCard node={node} />;
            case 'UPLOAD_IR': return <UploadIRCard node={node} updateNodeData={updateNodeData} />;
            case 'IR_HOLDER': return <IRHolderCard node={node} />;
            case 'FORMAL_VERIFY': return <FormalVerifyCard node={node} />;
            case 'SCENARIO_GENERATE': return (
                    <ScenarioGenerateCard 
                        node={node} 
                        updateNodeData={updateNodeData} 
                    />
                );
            case 'PROMPT_GENERATE': return (
                    <PromptGenerateCard 
                        node={node} 
                        nodes={nodes} 
                        connections={connections} 
                        updateNodeData={updateNodeData}
                        runFromNode={runFromNode}
                    />
                );
            case 'TEST_GENERATE': return (
                    <TestGenerateCard 
                        node={node} 
                        nodes={nodes} 
                        connections={connections} 
                        updateNodeData={updateNodeData}
                        runFromNode={runFromNode}
                    />
                );
            case 'VISUALIZATION': return <VisualizationCard node={node} />;
            case 'AEGIS': return <AegisCard node={node} />;
            case 'FORMAL_VIZ': return <FormalVizCard node={node} />;
            case 'TEST_EXECUTOR': return (
                    <TestExecutorCard 
                        node={node} 
                        nodes={nodes} 
                        connections={connections} 
                        updateNodeData={updateNodeData} 
                    />
                );
            case 'VERIFICATION_COMPARISON': return <VerificationComparisonCard node={node} />;
            case 'CHANGE_IMPACT': return <ChangeImpactCard node={node} updateNodeData={updateNodeData}/>;
            case 'SECURITY_REGRESSION': return <SecurityRegressionCard node={node} />;
            default: return null;
        }
    }

    return (
        <div className="h-screen bg-slate-900 text-white flex flex-col font-sans overflow-hidden">
            <NotificationToast 
                notification={notification} 
                onClose={() => setNotification(null)} 
            />

            {runTour && <PipelineTour run={runTour} onFinish={handleTourFinish} />}

            {/* Header */}
            <PipelineHeader 
                isLinking={isLinking}
                nodesCount={nodes.length}
                isRunning={isRunning}
                sessionName={sessionName}
                sessionId={sessionId}  
                hasUnsavedChanges={hasUnsavedChanges}
                onLoad={handleLoadSession}
                clearPipeline={clearPipeline}
                runPipeline={runPipeline}
                stopPipeline={stopPipeline}
                onSave={handleSaveSession} 
                onUndo={handleUndo}
                onRedo={handleRedo}
                canUndo={historyIndex > 0}
                canRedo={historyIndex < history.length - 1}
                onExportClick={() => setIsExportModalOpen(true)}      
            />
            
            <div className="flex flex-1 overflow-hidden">
                {/* Toolbox */}
                <ToolboxSidebar 
                    expandedCategories={expandedCategories}
                    toggleCategory={toggleCategory}
                    addNode={addNode}
                    clearPipeline={clearPipeline}
                    openTemplateModal={() => {
                        track(PipelineEvent.TEMPLATE_LIBRARY_OPENED);
                        setIsTemplateLibraryOpen(true);
                    }}
                />

                {/* Canvas */}
                <PipelineCanvas
                    canvasRef={canvasRef}
                    scale={scale}
                    offset={offset}
                    nodes={nodes}
                    connections={connections}
                    isLinking={isLinking}
                    setIsPanning={setIsPanning}
                    handleCanvasDragOver={handleCanvasDragOver}
                    handleCanvasDrop={handleCanvasDrop}
                    handleWheel={handleWheel}
                    handleCanvasMouseDown={handleCanvasMouseDown}
                    handleCanvasMouseMove={handleCanvasMouseMove}
                    deleteConnection={deleteConnection}
                    handleNodeDragStart={handleNodeDragStart}
                    runFromNode={runFromNode}
                    handleLinkClick={handleLinkClick}
                    deleteNode={deleteNode}
                    renderCardContent={renderCardContent}
                    onTouchMove={handleCanvasTouchMove}
                    onTouchEnd={handleCanvasTouchEnd}
                    onTouchCancel={handleCanvasTouchEnd}
                    handleNodeTouchStart={handleNodeTouchStart}
                    handleCanvasTouchStart={handleCanvasTouchStart}
                />

                {/* Feedback Modal */}
                <FeedbackModal 
                    isOpen={showFeedback} 
                    onClose={handleFeedbackSkip} 
                    onSubmit={handleFeedbackSubmit} 
                />

                {/* Template Library */}
                <TemplateLibraryModal
                    isOpen={isTemplateLibraryOpen}
                    onClose={() => setIsTemplateLibraryOpen(false)}
                    onSelectTemplate={applyTemplate}
                />

                {/* Demo Warning Modal */}
                <DemoWarningModal 
                    isOpen={showDemoWarning} 
                    onClose={handleWarningClose} 
                />
            </div>

            <SummaryPrompt 
                isOpen={showSummaryPrompt} 
                onDismiss={() => setShowSummaryPrompt(false)} 
                onAccept={handleAcceptSummary} 
            />
            
            <SummaryModal 
                isOpen={showSummaryModal} 
                onClose={() => setShowSummaryModal(false)} 
                isSummarizing={isSummarizing} 
                summarySteps={summarySteps} 
            />

            <ChatbotPanel
                activeContext={chatbotContext}
                workflowQuestionSuggestions={workflowQuestionSuggestions}
                onApplyPipelineSuggestion={applyPipelineSuggestion}
                canvasIsEmpty={nodes.length === 0}
                isPipelineRunning={isRunning}
                onOpenTemplateLibrary={() => setIsTemplateLibraryOpen(true)}
            />

            <ExportModal 
                isOpen={isExportModalOpen}
                onClose={() => setIsExportModalOpen(false)}
                sessionId={sessionId}
                sessionName={sessionName}
                hasUnsavedChanges={hasUnsavedChanges}
                onSaveRequested={() => handleSaveSession(sessionName)}
            />
        </div>
    );
};

export default PipelinePage;
