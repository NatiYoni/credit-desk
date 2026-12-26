IMAGE ?= credit-desk:$(shell git rev-parse --short HEAD)$(shell git diff --quiet HEAD || date +-%H%M%S)

.PHONY: check test cluster deploy smoke drills manifests terraform clean

check: ## Lint, types and unit tests. Needs only Node.
	npm run lint && npm run typecheck && npm test

test: ## Every test, against a real MySQL in Docker, with the coverage floor.
	npm run test:all

cluster: ## Local cluster with MySQL, sign-in, a wallet, Prometheus and Grafana.
	scripts/cluster.sh

deploy: ## Build this code and release it to the local cluster.
	docker build -q -t $(IMAGE) . && bash -c 'source scripts/lib.sh && load_image $(IMAGE)' && scripts/deploy.sh local $(IMAGE)

smoke: ## Walk through the whole flow on the local cluster.
	node scripts/smoke.ts

drills: ## Break the local cluster on purpose and count what was lost.
	node scripts/drills.ts

manifests: ## Check the Kubernetes files and the alert rules.
	scripts/check-manifests.sh

terraform: ## Check the AWS files. Creates nothing and needs no AWS account.
	cd infra/aws && terraform fmt -check -recursive && terraform init -backend=false && terraform validate && terraform test

clean:
	kind delete cluster --name credit-desk
