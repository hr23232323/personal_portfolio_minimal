# Personal Portfolio - Development & Production Makefile

# Production Variables
GCP_PROJECT=harsh-personal-projects-misc
APP_NAME=portfolio
CONTACT_APP_NAME=portfolio-contact

.PHONY: help dev up down logs clean build-world set-gcp-project build-cloud push deploy deploy-preview go-live build-contact push-contact deploy-contact

help:
	@echo "Portfolio Development Commands:"
	@echo ""
	@echo "Development:"
	@echo "  make dev           - Build website Docker image"
	@echo "  make up            - Start website server"
	@echo "  make down          - Stop website server"
	@echo "  make logs          - View website logs"
	@echo "  make clean         - Clean Docker resources"
	@echo "  make build-world   - Rebuild the 3D homepage (make deploy does this for you)"
	@echo ""
	@echo "Production Deployment (Cloud Run):"
	@echo "  make deploy        - Build image, push, and deploy to Cloud Run"
	@echo "  make deploy-preview - Deploy to a private preview URL with no public traffic"
	@echo "  make go-live       - Send all public traffic to the latest revision"
	@echo "  make build-cloud   - Build Docker image for Cloud Run"
	@echo "  make push          - Push image to GCR"
	@echo "  make deploy-contact - Deploy the Resend contact endpoint"
	@echo ""
	@echo "Server will be available at:"
	@echo "  http://localhost:8080"
	@echo ""
	@echo "Hot reload is automatic - just save your files!"

# ============================================================
# DEVELOPMENT COMMANDS
# ============================================================

dev:
	@echo "Building website Docker image..."
	docker build -t portfolio:dev .
	@echo "✓ Build complete. Run 'make up' to start the server."

up: dev
	@echo "Starting website server..."
	@docker ps -a --filter "name=portfolio-dev" --format '{{.ID}}' | xargs -r docker rm -f
	docker run -d \
		--name portfolio-dev \
		-p 8080:80 \
		-v $$(pwd):/srv \
		portfolio:dev
	@echo ""
	@echo "✓ Website running at http://localhost:8080"
	@echo "✓ Hot reload enabled - changes auto-refresh"
	@echo ""
	@echo "To view logs: make logs"
	@echo "To stop:      make down"

down:
	@echo "Stopping website server..."
	@docker stop portfolio-dev 2>/dev/null || true
	@docker rm portfolio-dev 2>/dev/null || true
	@echo "✓ Website server stopped"

logs:
	@echo "Showing website logs (Ctrl+C to exit)..."
	docker logs -f portfolio-dev

clean:
	@echo "Cleaning up Docker resources..."
	@docker stop portfolio-dev 2>/dev/null || true
	@docker rm portfolio-dev 2>/dev/null || true
	@docker rmi portfolio:dev 2>/dev/null || true
	@echo "✓ Cleanup complete"

# Rebuilds the world, then stamps index.html with a hash of the result, so browsers
# only download new files when something actually changed.
build-world:
	cd world-src && npm install --silent && npm run build
	@VERSION=$$(cat world/main.js world/style.css | shasum | cut -c1-8); \
	perl -pi -e "s/(world\/(?:main\.js|style\.css)\?v=)\w+/\$${1}$$VERSION/g" index.html; \
	echo "✓ World built, version $$VERSION"

# ============================================================
# PRODUCTION DEPLOYMENT (Cloud Run)
# ============================================================

set-gcp-project:
	@echo "Setting GCP project to $(GCP_PROJECT)..."
	gcloud config set project $(GCP_PROJECT)
	@echo "✓ GCP project set"

build-cloud:
	@echo "Building Docker image for Cloud Run (linux/amd64)..."
	docker buildx build \
		--platform linux/amd64 \
		-t gcr.io/$(GCP_PROJECT)/$(APP_NAME) \
		-f Dockerfile \
		.
	@echo "✓ Cloud Run image built"

push:
	@echo "Pushing image to Google Container Registry..."
	docker push gcr.io/$(GCP_PROJECT)/$(APP_NAME)
	@echo "✓ Image pushed to gcr.io/$(GCP_PROJECT)/$(APP_NAME)"

deploy: build-world set-gcp-project build-cloud push
	@echo "Deploying to Cloud Run..."
	gcloud run deploy $(APP_NAME) \
		--image gcr.io/$(GCP_PROJECT)/$(APP_NAME) \
		--platform managed \
		--region us-central1 \
		--allow-unauthenticated \
		--port 80
	@echo ""
	@echo "✓ Deployment complete!"
	@echo "Your site should be live at the URL shown above"

deploy-preview: build-world set-gcp-project
	docker buildx build --platform linux/amd64 -t gcr.io/$(GCP_PROJECT)/$(APP_NAME):preview -f Dockerfile .
	docker push gcr.io/$(GCP_PROJECT)/$(APP_NAME):preview
	gcloud run deploy $(APP_NAME) \
		--image gcr.io/$(GCP_PROJECT)/$(APP_NAME):preview \
		--platform managed \
		--region us-central1 \
		--port 80 \
		--no-traffic \
		--tag preview
	@echo "✓ Preview is up. Public traffic has not changed."

go-live: set-gcp-project
	gcloud run services update-traffic $(APP_NAME) --region us-central1 --to-latest
	@echo "✓ All traffic now goes to the latest revision"

build-contact:
	@echo "Building contact API image for Cloud Run (linux/amd64)..."
	docker buildx build \
		--platform linux/amd64 \
		-t gcr.io/$(GCP_PROJECT)/$(CONTACT_APP_NAME) \
		-f contact-api/Dockerfile \
		contact-api
	@echo "✓ Contact API image built"

push-contact:
	@echo "Pushing contact API image to Google Container Registry..."
	docker push gcr.io/$(GCP_PROJECT)/$(CONTACT_APP_NAME)
	@echo "✓ Contact API image pushed"

deploy-contact: set-gcp-project build-contact push-contact
	@echo "Deploying contact API to Cloud Run..."
	gcloud run deploy $(CONTACT_APP_NAME) \
		--image gcr.io/$(GCP_PROJECT)/$(CONTACT_APP_NAME) \
		--platform managed \
		--region us-central1 \
		--allow-unauthenticated \
		--port 8080 \
		--service-account portfolio-contact@$(GCP_PROJECT).iam.gserviceaccount.com \
		--memory 256Mi \
		--max-instances 2 \
		--timeout 15 \
		--set-env-vars "CONTACT_TO_EMAIL=harsh@harshrana.com,CONTACT_FROM_EMAIL=Harsh Rana <contact@mail.harshrana.com>,ALLOWED_ORIGINS=https://harshrana.com|https://www.harshrana.com,GCP_PROJECT=$(GCP_PROJECT)" \
		--set-secrets RESEND_API_KEY=portfolio-resend-api-key:latest
	@echo "✓ Contact API deployment complete"
