export class HostMonitoringError extends Error {
    constructor(readonly code: 'invalid_input' | 'not_handed_off') {
        super(code)
    }
}
