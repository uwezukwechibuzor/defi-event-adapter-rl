.PHONY: install typecheck lint fixtures test coverage verify grade docker-test docker-grade clean help
SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

SUBMISSION ?= src

# Default target
help: ## Print this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-20s %s\n", $$1, $$2}'

install: ## Install dependencies (from lockfile)
	npm ci

typecheck: ## Run TypeScript type checker
	npm run typecheck

lint: ## Run ESLint
	npm run lint

fixtures: ## Build fixture JSON files from specs
	npm run fixtures:build

test: ## Run full test suite
	npm test

coverage: ## Run tests with coverage gate (≥95% required)
	npm run test:coverage

verify: ## Run all checks: typecheck lint fixtures test coverage grade
	npm run verify

grade: ## Grade a submission (make grade SUBMISSION=path/to/dir)
	npm run grade -- --submission $(SUBMISSION) --out tmp/reward.json
	@cat tmp/reward.json

docker-test: ## Run the verifier in Docker (requires Docker daemon)
	docker compose up --build --exit-code-from verifier

docker-grade: ## Grade a submission in Docker (make docker-grade SUBMISSION=path/to/dir)
	mkdir -p out
	SUBMISSION=$(SUBMISSION) docker compose --profile grade run --rm grader
	@cat out/reward.json

clean: ## Remove build artifacts
	rm -rf dist dist-task coverage tmp out node_modules/.vite
