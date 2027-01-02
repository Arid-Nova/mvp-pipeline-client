/**
 * Each step of a run must use that run's data, and only its own button may start an LLM step.
 * Renders the real PipelinePage with the Auth Test Generation template and a faked API.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { gzipSync } from 'zlib';
import { mockedApi, renderPipelinePage } from '../__testutils__/renderPipelinePage';

jest.setTimeout(60000);

const pack = (value: unknown) => gzipSync(Buffer.from(JSON.stringify(value))).toString('base64');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });

const SCENARIO_STEP = 3;

const setup = async () => {
    const { container } = await renderPipelinePage();
    const canvas = container.querySelector<HTMLElement>('.tour-pipeline-canvas')!;
    let system = 'A';

    mockedApi.fetchRepoMetadata.mockResolvedValue({
        name: 'sys', repoUrl: 'https://github.com/org/sys', defaultBranch: 'main', latestCommit: 'c1',
        branches: ['main'], commitMap: { main: 'c1' },
    });
    mockedApi.createComponent.mockImplementation(async () => ({
        id: `index-${system}`,
        componentIndex: pack({ components: {} }),
        endpointIndex: pack({
            endpoints: { [`svc:${system}1`]: { serviceName: 'svc' }, [`svc:${system}2`]: { serviceName: 'svc' } },
        }),
    }));
    mockedApi.generateAuthVectors.mockImplementation(async () => ({ _id: `vectors-${system}`, vectors: {} }));
    mockedApi.generateScenarios.mockImplementation(async (indexId: any) => {
        const name = String(indexId).replace('index-', '');
        return {
            scenarios: [1, 2].map((n) => ({
                scenario_id: `scn_svc:${name}${n}`, endpoint: `/api/${name}${n}`, method: 'GET',
                expected_outcome: '', policy_inconsistencies: [],
            })),
        };
    });
    mockedApi.generatePrompts.mockImplementation(async (ids: any) => ({
        prompts: ids.map((id: string) => ({ scenario_id: id, prompt: 'p' })),
    }) as any);
    mockedApi.generateTestSuites.mockImplementation(async (_model: any, prompts: any) => ({
        status: 'success', generated: prompts.length, failed: 0, errors: [],
        tests: prompts.map((p: any) => ({ scenario_id: p.scenario_id, test_code: 'x' })),
    }) as any);

    fireEvent.click(screen.getByRole('button', { name: /template library/i }));
    fireEvent.click(await screen.findByRole('button', { name: /auth test generation/i }));
    await waitFor(() => expect(within(canvas).getByText('System Source')).toBeInTheDocument());
    fireEvent.change(within(canvas).getByPlaceholderText('Enter or Auto-filled'), { target: { value: 'sys' } });
    fireEvent.change(within(canvas).getByPlaceholderText('e.g., https://github.com/...'), {
        target: { value: 'https://github.com/org/sys' },
    });

    const click = async (element: Element) => { fireEvent.click(element); await settle(); };
    return {
        canvas,
        analyze: (name: string) => { system = name; },
        run: async () => {
            await click(screen.getByRole('button', { name: /run pipeline/i }));
            await waitFor(() => expect(screen.getByRole('button', { name: /run pipeline/i })).toBeEnabled());
        },
        playStep: (index: number) => click(within(canvas).getAllByTitle('Run this step')[index]),
        clickButton: (name: RegExp) => click(within(canvas).getByRole('button', { name })),
        toggleScenario: (index: number) => click(within(canvas).getAllByRole('checkbox')[index]),
    };
};

const promptedScenarios = (call: number) => mockedApi.generatePrompts.mock.calls[call][0];
const testedScenarios = (call: number) =>
    mockedApi.generateTestSuites.mock.calls[call][1]!.map((prompt) => prompt.scenario_id);

describe('PipelinePage run data', () => {
    it('reaches scenarios on the first Run, using that run\'s analysis, and stops before the LLM steps', async () => {
        const page = await setup();

        await page.run();

        expect(mockedApi.generateScenarios).toHaveBeenCalledTimes(1);
        expect(mockedApi.generateScenarios.mock.calls[0].slice(0, 2)).toEqual(['index-A', 'vectors-A']);
        expect(mockedApi.generatePrompts).not.toHaveBeenCalled();
        expect(mockedApi.generateTestSuites).not.toHaveBeenCalled();
        expect(within(page.canvas).queryByText(/No endpoints found|No scenarios selected/)).toBeNull();
    });

    it('uses the new analysis on every rerun and never starts the LLM steps', async () => {
        const page = await setup();

        await page.run();
        page.analyze('B');
        await page.run();
        await page.run();
        await page.run();

        const analyses = mockedApi.generateScenarios.mock.calls.map((call) => call.slice(0, 2));
        expect(analyses).toEqual([
            ['index-A', 'vectors-A'], ['index-B', 'vectors-B'], ['index-B', 'vectors-B'], ['index-B', 'vectors-B'],
        ]);
        expect(mockedApi.generatePrompts).not.toHaveBeenCalled();
        expect(mockedApi.generateTestSuites).not.toHaveBeenCalled();
    });

    it('keeps the Scenario card\'s own Run button working without starting the LLM steps', async () => {
        const page = await setup();
        await page.run();
        mockedApi.generateScenarios.mockClear();

        await page.playStep(SCENARIO_STEP);

        expect(mockedApi.generateScenarios.mock.calls.map((call) => call.slice(0, 2))).toEqual([['index-A', 'vectors-A']]);
        expect(mockedApi.generatePrompts).not.toHaveBeenCalled();
    });

    it('still runs the JavaScript prompt and test steps, which do not call an LLM', async () => {
        const page = await setup();
        mockedApi.createComponent.mockResolvedValue({
            id: 'index-js',
            componentIndex: pack({ components: {}, javascriptExtraction: { securityAnalysis: { status: 'complete' } } }),
            endpointIndex: pack({ endpoints: {} }),
        });
        mockedApi.postJavaScriptStage.mockResolvedValue({ status: 'complete' });

        await page.run();

        const calls = mockedApi.postJavaScriptStage.mock.calls.map((call) => call.slice(0, 2));
        expect(calls).toContainEqual(['ANALYSIS', '/scenarios/javascript']);
        expect(calls).toContainEqual(['TEST', '/testsuites/javascript']);
        expect(mockedApi.generatePrompts).not.toHaveBeenCalled();
        expect(mockedApi.generateTestSuites).not.toHaveBeenCalled();

        // These cards save their payload, so a copy of the components on each one could fill sessionStorage.
        const saved = JSON.parse(sessionStorage.getItem('pipeline_nodes')!);
        const payloads = saved.filter((node: any) => node.data.javascriptAnalysis).map((node: any) => node.data.payload);
        expect(payloads.length).toBeGreaterThan(0);
        payloads.forEach((payload: any) => expect(payload).not.toHaveProperty('componentPayload'));
    });

    it('does not send old prompts to the LLM on Regenerate; Execute LLM sends the new ones', async () => {
        const page = await setup();
        await page.run();
        if (mockedApi.generateScenarios.mock.calls.length === 0) await page.playStep(SCENARIO_STEP);

        await page.clickButton(/generate prompts/i);
        await page.toggleScenario(1);
        await page.clickButton(/^regenerate$/i);

        expect(promptedScenarios(0)).toEqual(['scn_svc:A1', 'scn_svc:A2']);
        expect(promptedScenarios(1)).toEqual(['scn_svc:A1']);
        expect(mockedApi.generateTestSuites).not.toHaveBeenCalled();

        await page.clickButton(/execute llm/i);

        expect(mockedApi.generateTestSuites).toHaveBeenCalledTimes(1);
        expect(testedScenarios(0)).toEqual(['scn_svc:A1']);
        expect(within(page.canvas).getByText('Received 1 tests. Ready for execution.', { exact: false })).toBeInTheDocument();
    });
});
