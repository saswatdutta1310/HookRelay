.PHONY: up demo down check smoke

up:
	docker compose --profile app up -d --build --wait

demo:
	docker compose -f docker-compose.yml -f docker-compose.demo.yml --profile app up -d --build --wait
	./scripts/demo_seed.sh

down:
	docker compose --profile app --profile observability down

check:
	cd backend && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test --lib
	cd frontend && npm run lint && npm run typecheck && npm test && npm run build
	cd tools/receiver && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
	cd tools/bench && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
	node scripts/verify_standard_webhooks.mjs

smoke:
	./scripts/smoke_m4.sh
