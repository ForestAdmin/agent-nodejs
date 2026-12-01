# ForestAdmin Example Agent - @forestadmin/_example

## Introduction

This package serves as an example agent for Forest Admin. Its purpose is to demonstrate and test the agent's features and facilitate debugging across the entire project.

## Setup Instructions

1. **Clone and Install Dependencies**

   Clone the whole repository and navigate into the `agent-nodejs` directory. Run the following commands to install all dependencies and auto-link all packages:

    ```bash
    yarn && yarn bootstrap
    ```
    
    Start building the project and watch for changes:

    ```bash
    yarn build:watch
    ```

   Then, navigate to the `_example` directory:
   
    ```bash
    cd packages/_example
    ```

2. **Configure the Agent**

   Create a copy of the `.env.example` file and rename it to `.env`. Configure the agent by providing necessary credentials in the `.env` file.

3. **Setup and Seed Databases**

   The agent uses Postgres, MySQL, MariaDB, MSSQL and MongoDB. Two ways to run them:

   - **Light mode**, the default (under 1 GB of RAM): only the `postgres` and `mongodb` containers
     run, and the MySQL, MariaDB and MSSQL models live in their own databases of the Postgres
     container (`example_mysql`, `example_mariadb`, `example_mssql`).
     Forest sees the same collections, fields and relations as in full mode.

     ```bash
     docker compose up -d
     ```

   - **Full mode** (MSSQL alone can take up to 2 GB of RAM): every engine in its own container,
     with `EXAMPLE_LIGHT=false` in `.env`.

     ```bash
     docker compose --profile full up -d
     ```

   The three light-mode databases are created when the Postgres volume is first initialized. If
   your volume is older than that, create them once:

    ```bash
    docker compose exec postgres psql -U example -d example -f /docker-entrypoint-initdb.d/light-mode-databases.sql
    ```

   Then seed the databases, in either mode:

    ```bash
    yarn db:seed
    ```

   The seed drops and refills the databases it writes. Two checkouts on one machine share them, so
   to give a checkout data of its own set `EXAMPLE_DATABASE` in its `.env` (for example
   `example_mine`) and create its databases once before seeding:

    ```bash
    for db in example_mine example_mine_mysql example_mine_mariadb example_mine_mssql; do
      docker compose exec postgres createdb -U example "$db"
    done
    ```

   MongoDB creates its database on first write. In full mode the MySQL, MariaDB and MSSQL
   containers are still shared and keep their `example` database.

   The data is the back office of a bank, built by `@forestadmin/datasource-demo-bank`: generated
   from a fixed seed but dated back from the hour you seed, so ids and volumes shift a little from
   one seed to the next. Run `yarn db:seed` again to bring the dates back to today. The tables are
   split across the datasources:

   | Datasource | Collections |
   |---|---|
   | Postgres (Sequelize) | `customers`, `individuals`, `businesses`, `accounts`, `customer_members` |
   | MySQL (Sequelize) | `transactions`, `counterparties` |
   | MSSQL (Sequelize) | `chargebacks`, `dispute_requests`, `dispute_transactions` |
   | MariaDB (SQL) | `cards`, `active_cards` (a view) |
   | SQLite (SQL, `assets/db.sqlite`) | `alerts`, `investigations`, `sar_reports` |
   | MongoDB (Mongoose) | `kyc_cases`, with its applicant and documents |
   | MongoDB (Mongo, flattened) | `card_transactions`, with its device and authorization |
   | HTTP API (custom datasource) | `card_merchants` |

   `card_merchants` is served by a small HTTP API the agent starts on `HTTP_PORT_MERCHANTS_API`
   (3359 by default), from the `assets/card-merchants.json` file the seed writes.


## Running the Agent

To start the development server, run the following command:

```bash
yarn start
```

## Running the Agent with the Workflow Executor

`start:with-executor` launches both the agent and the workflow executor side-by-side using `concurrently`. The executor waits for the agent to be ready before starting.

### 1. Start the executor's Postgres database

```bash
yarn db:executor:up
```

Starts a dedicated Postgres container on `localhost:5452` (separate from the agent databases).

### 2. Add executor variables to `.env`

The script sources the `_example` `.env` file and maps two variables to the executor's expected names. Add these to your `.env`:

```dotenv
# Workflow executor
EXECUTOR_AGENT_URL=http://localhost:3310   # must match the port your agent listens on
EXECUTOR_DATABASE_URL=postgres://executor:password@localhost:5452/workflow_executor
```

`FOREST_ENV_SECRET` and `FOREST_AUTH_SECRET` are already required by the agent and are reused by the executor automatically.

### 3. Install `tsx` (if not already available)

The executor CLI uses `tsx` for fast TypeScript execution without a build step:

```bash
npm install -g tsx
```

### 4. Start both processes

```bash
yarn start:with-executor
```

Expected output (two prefixed streams):

```
[agent]    Forest Admin agent listening on port 3310
[executor] [forest-workflow-executor] Starting (database mode)
[executor] [forest-workflow-executor] Ready on http://localhost:3400
[executor] {"message":"Poll cycle completed","fetched":0,"dispatching":0}
```

### Running against a specific AI provider

By default the executor uses Forest's AI server. To drive it with your own provider instead:

```bash
yarn start:with-executor:with-openai      # needs OPENAI_API_KEY in .env
yarn start:with-executor:with-anthropic   # needs ANTHROPIC_API_KEY in .env
yarn start:with-executor:with-bedrock     # needs AWS credentials, no API key
```

Bedrock is the odd one out: it takes no `AI_API_KEY` and reads the standard AWS credential chain,
so put `AWS_PROFILE` (or `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) and `AWS_REGION` in `.env`.
Override the model with `BEDROCK_MODEL`; it defaults to `eu.anthropic.claude-sonnet-5`.

### Teardown

```bash
yarn db:executor:down   # stop the executor DB container
```
