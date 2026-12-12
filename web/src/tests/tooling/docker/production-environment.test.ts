import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDeploymentEnvironmentVariable } from '@/lib/Environment/deployment-environment.ts'
import { parsePublicOrigin } from '@/lib/ManagementOrigin/origin.ts'

const root = fileURLToPath(new URL('../../../../..', import.meta.url))
const composeTimeoutMs = 10_000

// Let Compose reach its own deadline and clean up before the test runner aborts.
setDefaultTimeout(composeTimeoutMs + 5_000)

async function render(environment: Record<string, string>) {
    const directory = await mkdtemp(join(tmpdir(), 'rentnerproxy-compose-environment-'))
    try {
        // Compose resolves the service's env_file relative to the Compose file itself.
        const compose = join(directory, 'docker-compose.yml')
        await copyFile(join(root, 'docker-compose.yml'), compose)
        const envFile = join(directory, '.env')
        const fixture = {
            RENTNERPROXY_IMAGE: 'rentnerproxy:fixture',
            SMTP_HOST: 'smtp.example.invalid',
            SMTP_FROM: 'fixture@example.invalid',
            ...environment,
        }
        await writeFile(
            envFile,
            Object.entries(fixture)
                .map(([name, value]) => name + '=' + value)
                .join('\n') + '\n',
        )
        // Shell values otherwise take precedence over --env-file during interpolation.
        const shell = { ...process.env }
        for (const name of Object.keys(fixture)) delete shell[name]
        const child = Bun.spawn(
            [
                'docker',
                'compose',
                '--env-file',
                envFile,
                '--file',
                compose,
                'config',
                '--format=json',
            ],
            {
                cwd: directory,
                env: shell,
                stdout: 'pipe',
                stderr: 'pipe',
                timeout: composeTimeoutMs,
            },
        )
        const [exit, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
        ])
        expect(exit, stderr).toBe(0)
        const variables: Record<string, string> =
            JSON.parse(stdout).services.rentnerproxy.environment
        expect(variables.SMTP_HOST).toBe(fixture.SMTP_HOST)
        return variables
    } finally {
        await rm(directory, { force: true, recursive: true })
    }
}

describe.skipIf(Bun.which('docker') === null)('production Compose environment aliases', () => {
    test.each(['new', 'legacy', 'both'] as const)('accepts %s names', async (configuration) => {
        const environment = await render({
            ...(configuration !== 'legacy'
                ? {
                      PUBLIC_ORIGIN: 'https://management.example.com',
                      PROXY_TRUSTED_PROXY_CIDRS: '192.0.2.0/24',
                  }
                : {}),
            ...(configuration !== 'new'
                ? {
                      RENTNERPROXY_PUBLIC_ORIGIN: 'https://legacy.example.com',
                      RENTNERPROXY_PROXY_TRUSTED_PROXY_CIDRS: '2001:db8::/64',
                  }
                : {}),
        })
        expect(readDeploymentEnvironmentVariable('PUBLIC_ORIGIN', environment)).toBe(
            configuration === 'legacy'
                ? 'https://legacy.example.com'
                : 'https://management.example.com',
        )
        expect(readDeploymentEnvironmentVariable('PROXY_TRUSTED_PROXY_CIDRS', environment)).toBe(
            configuration === 'legacy' ? '2001:db8::/64' : '192.0.2.0/24',
        )
    })

    test('passes legacy names through the service env file for application resolution', async () => {
        const legacy = {
            RENTNERPROXY_PUBLIC_ORIGIN: 'https://legacy.example.com',
            RENTNERPROXY_PROXY_TRUSTED_PROXY_CIDRS: '192.0.2.0/24',
        }
        const environment = await render(legacy)
        expect(environment).toMatchObject(legacy)
        expect(environment.PUBLIC_ORIGIN).toBeUndefined()
        expect(environment.PROXY_TRUSTED_PROXY_CIDRS).toBeUndefined()
    })

    test('keeps an explicitly empty new trust list authoritative', async () => {
        const environment = await render({
            PUBLIC_ORIGIN: 'https://management.example.com',
            PROXY_TRUSTED_PROXY_CIDRS: '',
            RENTNERPROXY_PROXY_TRUSTED_PROXY_CIDRS: '192.0.2.0/24',
        })
        expect(readDeploymentEnvironmentVariable('PROXY_TRUSTED_PROXY_CIDRS', environment)).toBe('')
    })

    test('keeps a missing public origin invalid for application startup validation', async () => {
        const environment = await render({})
        expect(environment.PUBLIC_ORIGIN).toBeUndefined()
        expect(
            parsePublicOrigin(
                readDeploymentEnvironmentVariable('PUBLIC_ORIGIN', environment),
                'production',
            ),
        ).toBeNull()
    })
})
