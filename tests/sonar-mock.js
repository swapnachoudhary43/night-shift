export function createSonarMockFetch({
  issues = [],
  analyses = [{ key: 'analysis-1', date: new Date().toISOString(), revision: 'abc123' }],
  gateStatus = 'OK',
  conditions = [],
  issueStatusByKey = {},
  httpStatus = 200,
  networkError = null
} = {}) {
  return async (url) => {
    if (networkError) {
      throw new Error(networkError);
    }
    if (httpStatus === 401 || httpStatus === 403) {
      return {
        ok: false,
        status: httpStatus,
        statusText: 'Unauthorized',
        text: async () => 'Insufficient privileges',
        json: async () => ({ errors: [{ msg: 'Unauthorized' }] })
      };
    }
    if (httpStatus >= 400) {
      return {
        ok: false,
        status: httpStatus,
        statusText: 'Error',
        text: async () => 'SonarCloud error',
        json: async () => ({ errors: [{ msg: 'error' }] })
      };
    }

    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/project_analyses/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ analyses, paging: { total: analyses.length } })
      };
    }
    if (parsed.pathname.endsWith('/qualitygates/project_status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ projectStatus: { status: gateStatus, conditions } })
      };
    }
    if (parsed.pathname.endsWith('/issues/search')) {
      const requested = parsed.searchParams.get('issues');
      if (requested) {
        const match = issues.find((issue) => issue.key === requested) || {
          key: requested,
          status: issueStatusByKey[requested] || 'OPEN'
        };
        const status = issueStatusByKey[requested] || match.status || 'OPEN';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            total: 1,
            issues: [{ ...match, status, issueStatus: status === 'OPEN' ? 'OPEN' : 'FIXED' }]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ total: issues.length, issues })
      };
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({ total: issues.length, issues })
    };
  };
}
