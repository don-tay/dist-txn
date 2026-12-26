# Distributed Transaction System

A wallet-transaction system demonstrating the Saga pattern with choreography.

## Tech Stack

- **Framework**: NestJS (monorepo)
- **Message Broker**: Kafka
- **Database**: PostgreSQL
- **Language**: TypeScript (strict mode, ESM)

## Project Structure

```
dist-txn/
├── apps/
│   ├── transaction-service/   # Transfer initiation, saga coordination
│   └── wallet-service/        # Wallet CRUD, debit/credit operations
├── libs/
│   └── common/                # Shared constants, types, utilities
├── docker/
│   └── init-db.sql           # Database initialization script
├── docs/
│   └── SPECS.md              # Full specifications
├── img/                       # Architecture diagrams
├── docker-compose.yml         # PostgreSQL + Kafka infrastructure
└── package.json
```

## Quick Start

### 1. Install dependencies and build

Use the Node.js version in `.nvmrc` (with nvm, run `nvm install`). The build compiles `@app/common` and both services.

The monetary protocol now requires version 2 messages and a coordinated upgrade.
Read [timeout recovery and the legacy-message fence](docs/TIMEOUT_RECOVERY.md)
before running new services against an existing database or Kafka backlog.

```bash
npm ci
npm run build:all
```

### 2. Start local infrastructure

PostgreSQL 18 stores the cluster under `/var/lib/postgresql`. If you have data from the old `/var/lib/postgresql/data` mount, back it up before recreating the container.

```bash
docker compose up -d --wait
```

### 3. Run the services

For the first start against **empty local databases**, enable schema synchronization as shown below. On subsequent starts, omit both environment variable assignments.

```bash
# Terminal 1 - Transaction Service (port 3000)
TRANSACTION_DB_SYNCHRONIZE=true npm run start:transaction-service

# Terminal 2 - Wallet Service (port 3001)
WALLET_DB_SYNCHRONIZE=true npm run start:wallet-service
```

### 4. Health Checks

```bash
# Transaction Service
curl http://localhost:3000/health

# Wallet Service
curl http://localhost:3001/health
```

## Development

### Linting

```bash
# Run ESLint with auto-fix
npm run lint

# Check only (no auto-fix)
npm run lint:check
```

### Formatting

```bash
# Format code with Prettier
npm run format

# Check formatting
npm run format:check
```

### Testing

Stop both application processes and leave Docker running. The end-to-end suite starts its own applications and **drops and recreates both configured database schemas**. Use disposable local databases only.

```bash
npm run test:e2e
```

## Services

| Service             | Port | Description                              |
| ------------------- | ---- | ---------------------------------------- |
| Transaction Service | 3000 | REST API for transfers                   |
| Wallet Service      | 3001 | REST API for wallets                     |
| PostgreSQL          | 5432 | Database (transaction_db + wallet_db)    |
| Kafka               | 9092 | Message broker                           |
| Kafka UI            | 8080 | Kafka management UI                      |

## Environment Variables

Create a `.env` file in the root:

```env
# Transaction Service Database
TRANSACTION_DB_HOST=localhost
TRANSACTION_DB_PORT=5432
TRANSACTION_DB_USER=transaction_user
TRANSACTION_DB_PASSWORD=transaction_pass
TRANSACTION_DB_NAME=transaction_db

# Wallet Service Database
WALLET_DB_HOST=localhost
WALLET_DB_PORT=5432
WALLET_DB_USER=wallet_user
WALLET_DB_PASSWORD=wallet_pass
WALLET_DB_NAME=wallet_db

# Kafka
KAFKA_BROKERS=localhost:9092

# Optional: delete published outbox rows after seven days. Unset disables cleanup.
# OUTBOX_RETENTION_DAYS=7
```

Before upgrading existing databases, apply the updated
[maintenance SQL](docker/timeout-recovery-schema.sql) for the recovery counter
and both outbox indexes, even if cleanup stays disabled. See
[recovery and retention](docs/TIMEOUT_RECOVERY.md) for rollout and capacity.

## Documentation

See [docs/SPECS.md](docs/SPECS.md) for full specifications including:

- Functional requirements
- Entity definitions
- API specifications
- Saga flow diagrams
