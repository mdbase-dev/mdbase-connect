## Fixed

- The unified npm planner treats npm's own `0.0.0-stage` placeholder on a newly bootstrapped SDK name (`@mdbase-dev/sdk-staging`, `@mdbase-dev/sdk-lab`) as part of the bootstrap. Before, it refused to plan the first qualified RC.
