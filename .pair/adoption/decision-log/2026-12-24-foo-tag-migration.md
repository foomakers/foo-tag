# Foo Tag migration

- Decision: move the existing private repository to `foomakers/foo-tag` and rename the product FooTag.
- GitHub Projects cannot transfer an organization-owned project directly between organizations. Recreate the board as Foomakers project 6, retaining original issues, states and native dependencies.
- Rebrand documentation and configuration together. Existing deployed cloud resources, parameter paths and local data may still use the former name: plan and verify their migration before deploying renamed infrastructure; do not delete the original resources until data and configuration are verified.
