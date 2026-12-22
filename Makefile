include puddle.mk
ACCEPTED_WARNINGS = deno-command

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read extensions/models/
