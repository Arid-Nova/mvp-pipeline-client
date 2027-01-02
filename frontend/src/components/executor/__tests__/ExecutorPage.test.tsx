/** Runs a test from the real Test Executor page, with a faked server and code editor. */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ExecutorPage from '../ExecutorPage';
import { executeTest } from '../../../services/api';

jest.mock('../../../services/api', () => ({ executeTest: jest.fn() }));
jest.mock('@monaco-editor/react', () => ({ __esModule: true, default: () => null }));
jest.mock('../tour/TestTour', () => ({ TestTour: () => null }));
// Same Jest 27 shims as renderPipelinePage.tsx, which explains why they are needed.
jest.mock('react-router-dom', () => {
    const { TextEncoder, TextDecoder } = jest.requireActual('util');
    Object.assign(global, { TextEncoder, TextDecoder });
    return jest.requireActual('react-router-dom/dist/index.js');
}, { virtual: true });
jest.mock('react-router/dom', () => jest.requireActual('react-router/dist/development/dom-export.js'), { virtual: true });

const mockedExecuteTest = executeTest as jest.MockedFunction<typeof executeTest>;

const ADMIN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.admin-signature_1';
const USER = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.user-signature_2';

type RunResult = { stdout?: string; stderr?: string; returncode: number };

/** Pastes the tokens, runs the test and returns the text on the page. */
const run = async (data: RunResult, { tokens = [ADMIN, USER], language = 'python', code = 'code' } = {}) => {
    mockedExecuteTest.mockResolvedValue({ ok: true, status: 200, data } as any);
    const state = {
        tests: [{ scenario_id: 'scn_a', test_code: code }],
        language, targetUrl: 'http://target', roles: ['ROLE_ADMIN', 'ROLE_USER'],
    };
    const { container } = render(
        <MemoryRouter initialEntries={[{ pathname: '/executor', state }]}><ExecutorPage /></MemoryRouter>
    );
    screen.getAllByPlaceholderText('eyJhbGci...').forEach((input, i) => {
        fireEvent.change(input, { target: { value: tokens[i] } });
    });
    fireEvent.click(screen.getByRole('button', { name: /run this test/i }));
    await screen.findByText('Execution Breakdown');
    return container.textContent!;
};

describe('ExecutorPage output', () => {
    beforeEach(() => mockedExecuteTest.mockReset());

    it('shows why a pytest check failed, which pytest writes to stdout', async () => {
        const page = await run({ returncode: 1, stderr: '', stdout: 'E   assert 403 == 401\n1 failed, 4 passed' });

        expect(page).toContain('assert 403 == 401');
        expect(page).toContain('1 failed, 4 passed');
    });

    it('still shows stderr', async () => {
        const page = await run({ returncode: 2, stderr: 'No module named foo', stdout: 'collected 0 items' });

        expect(page).toContain('No module named foo');
        expect(page).toContain('collected 0 items');
    });

    it('replaces each pasted token with its name and keeps the rest of the error', async () => {
        const page = await run({
            returncode: 1,
            stderr: `admin=${ADMIN}`,
            stdout: `    headers = {'Authorization': 'Bearer ${USER}'}\nE   assert 403 == 401`,
        });

        expect(page).toContain('admin=<ADMIN_TOKEN>');
        expect(page).toContain("headers = {'Authorization': 'Bearer <USER_TOKEN>'}");
        expect(page).toContain('assert 403 == 401');
        expect(page).not.toContain('eyJ');
        expect(page).not.toContain('signature');
    });

    it('hides tokens that pytest shortened, and tokens that were not pasted', async () => {
        const page = await run({
            returncode: 1,
            stdout: `{'Authorization': 'Bearer eyJhbGciOi...in-signature_1'}\ntoken = 'eyJhbGciOi...er-signature_2'\n`
                + `"Authorization": "Bearer opaque-secret/9+x=="\nE   assert 403 == 401`,
        });

        expect(page).not.toContain('eyJ');
        expect(page).not.toContain('signature');
        expect(page).not.toContain('opaque-secret');
        expect(page).not.toContain('9+x');
        expect(page).toContain('assert 403 == 401');
    });

    it('hides the end of a shortened token when nothing before it marks it as a token', async () => {
        const token = `${ADMIN}-a-long-ending-of-the-signature`;
        const page = await run(
            { returncode: 1, stdout: "{'X': '1...long-ending-of-the-signature'}\nE   assert 403 == 401" },
            { tokens: [token, USER] },
        );

        expect(page).not.toContain('ending-of-the-signature');
        expect(page).toContain('assert 403 == 401');
    });

    it('hides even a short token ending after "...", as pytest prints in its error line', async () => {
        const page = await run({
            returncode: 1,
            stdout: "E   AssertionError: assert (403, {'Autho...gnature_1'}) == (401, {})\nE   ...Full output truncated",
        });

        expect(page).not.toContain('gnature_1');
        expect(page).toContain("assert (403, {'Autho...<HIDDEN_TOKEN>'}) == (401, {})");
        expect(page).toContain('...Full output truncated');
    });

    it('hides URL-encoded and slash-escaped copies of a pasted token', async () => {
        const token = 'Ab3/De5+Gh7/Jk9+Mn1/Pq4=';
        const page = await run({
            returncode: 1,
            stdout: 'GET /a?key=Ab3%2FDe5%2BGh7%2FJk9%2BMn1%2FPq4%3D\n{"key": "Ab3\\/De5+Gh7\\/Jk9+Mn1\\/Pq4="}',
        }, { tokens: [token, USER] });

        expect(page).toContain('GET /a?key=<ADMIN_TOKEN>');
        expect(page).toContain('{"key": "<ADMIN_TOKEN>"}');
    });

    it.each([
        ['as pasted', 'zqQGRVGu+QvxW/8kLm2Np4Rs6Tu8'],
        ['pasted with a Bearer prefix', 'Bearer zqQGRVGu+QvxW/8kLm2Np4Rs6Tu8'],
    ])('hides both ends of a shortened token that is not a JWT (%s)', async (_label, token) => {
        const page = await run({
            returncode: 1,
            stdout: "E   assert 'zqQGRVGu+Qv...Rs6Tu8' == 'other'\nGET /a?key=zqQGRVGu...\nE   ...Full output truncated",
        }, { tokens: [token, USER] });

        expect(page).toContain("assert '<HIDDEN_TOKEN>...<HIDDEN_TOKEN>' == 'other'");
        expect(page).toContain('GET /a?key=<HIDDEN_TOKEN>...');
        expect(page).toContain('...Full output truncated');
    });

    it('stays fast on one very long line', async () => {
        const output = 'a'.repeat(1_000_000);
        const page = await run({ returncode: 1, stdout: output });

        expect(page).toContain(output);
    }, 10000);

    it('hides a token that is part of another token, and ignores spaces around a pasted token', async () => {
        const page = await run({ returncode: 1, stdout: 'a=secret b=secret-extra' }, { tokens: ['secret', ' secret-extra '] });

        expect(page).toContain('a=<ADMIN_TOKEN> b=<USER_TOKEN>');
    });

    it('leaves the output alone when the token boxes are empty, and keeps the fake token visible', async () => {
        const output = "E   assert 403 == 401\nheaders = {'Authorization': 'Bearer invalid-mock-token'}";
        const page = await run({ returncode: 1, stdout: output }, { tokens: ['', ''] });

        expect(page).toContain(output);
    });

    it('hides tokens when a test passes', async () => {
        const page = await run({ returncode: 0, stdout: `1 passed ${ADMIN}` });

        expect(page).toContain('1 passed <ADMIN_TOKEN>');
        expect(page).not.toContain('eyJ');
    });

    it('hides tokens in cURL output', async () => {
        const page = await run(
            { returncode: 0, stdout: `> Authorization: Bearer ${USER} 200` },
            { language: 'curl', code: 'curl http://target/a' },
        );

        expect(page).toContain('Authorization: Bearer <USER_TOKEN> 200');
        expect(page).not.toContain('eyJ');
    });

    it('still sends the real tokens to the server', async () => {
        await run({ returncode: 1, stdout: 'x' }, { code: 'a = "Bearer <ADMIN_TOKEN>"; u = "Bearer <USER_TOKEN>"' });

        expect(mockedExecuteTest).toHaveBeenCalledWith('python', { code: `a = "Bearer ${ADMIN}"; u = "Bearer ${USER}"` });
    });
});
