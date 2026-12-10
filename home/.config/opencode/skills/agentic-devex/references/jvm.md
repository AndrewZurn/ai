# JVM Playbook (Java, Kotlin, Gradle, Maven, and Spring Boot)

Read this reference when auditing Java, Kotlin, Gradle, Maven, or Spring Boot repositories.

## Shared Gradle and Maven — Token Efficiency

- **Gradle**:
  - Always pass `--console=plain` in non-interactive shells to eliminate ANSI progress bars and redraw spam.
  - Use `-q` or configure failure-only `testLogging` (`events("failed")`, `exceptionFormat = TestExceptionFormat.SHORT`, `showStandardStreams = false`) so passing tests stay silent while failures stay readable.
  - Use `--warning-mode=summary` (or fix/suppress repetitive deprecation warnings) when Gradle deprecation chatter floods output.
- **Maven**:
  - Pass `-q -B` (`--quiet --batch-mode`) or `-Dorg.slf4j.simpleLogger.defaultLogLevel=warn` to suppress download and plugin progress noise.
  - Enable Surefire `<redirectTestOutputToFile>true</redirectTestOutputToFile>` so stdout stays concise while full test logs remain under `target/surefire-reports/`. Avoid `<trimStackTrace>true</trimStackTrace>` when those reports serve as the full diagnostic artifact (trim only the console excerpt instead).

## Shared Gradle and Maven — Build and Test Speed

- **Fast compile-only feedback loop**:
  - Especially important when an agent environment has no active Kotlin/Java LSP: expose a compile-only command so compiler errors return in seconds without packaging or running full suites:
    - Gradle: `./gradlew :module:compileTestKotlin --console=plain -q` or `:module:compileTestJava`
    - Maven: `mvn -q -B -pl module test-compile`
- **Gradle caching and parallelism** (`gradle.properties`):
  - Check for `org.gradle.daemon=true`, `org.gradle.caching=true`, `org.gradle.parallel=true`, `org.gradle.vfs.watch=true`, and `org.gradle.configuration-cache=true` (verify plugin compatibility before recommending configuration cache globally).
  - Avoid `./gradlew clean` in inner loops; it destroys incremental state. Use `--offline` when dependencies are already cached locally.
- **Maven speed**:
  - Check for parallel module execution (`-T 1C`), scoped module builds (`-pl <module> -am`), and Maven Daemon (`mvnd`) as a local speedup option.
- **Targeted test execution**:
  - Gradle: `./gradlew :module:test --tests "pkg.FooTest.shouldBar" --console=plain` (add `--rerun-tasks` only when intentionally re-checking cached or flaky tests; avoid bundling `check`, fat-JAR packaging, or JaCoCo into inner-loop unit runs).
  - Maven: `mvn -q -B -pl module -Dtest=FooTest#shouldBar test-compile surefire:test`.

## Spring Boot — Noise Control and Test Speed

- **Quiet test logs**:
  - Disable the ASCII banner in test config: `spring.main.banner-mode=off`.
  - Provide a test-only `src/test/resources/logback-test.xml` that sets chatty framework loggers (`org.springframework`, `org.hibernate`, `org.testcontainers`, `com.zaxxer.hikari`, `io.netty`) to `WARN` while keeping application failure diagnostics clear.
- **Spring TestContext cache hygiene** (frequent hidden slowdown):
  - Audit tests for `@DirtiesContext`, per-class `@MockBean`/`@MockitoBean` permutations, or varying `@TestPropertySource` / `@ActiveProfiles` annotations that break Spring's context cache and trigger repeated full context startups.
  - Consolidate shared integration test base classes/configurations and prefer pure unit tests wherever Spring wiring is unnecessary.
- **Test slices and tier separation**:
  - Prefer the fast pyramid: pure unit tests -> sliced tests (`@WebMvcTest`, `@DataJpaTest`, `@JsonTest`) -> full `@SpringBootTest` integration tests.
  - Separate integration tests via JUnit `@Tag("integration")` plus Gradle JVM Test Suites (`integrationTest`) or Maven Failsafe (`*IT.java`) so the default unit command runs in seconds.
- **Testcontainers**:
  - Replace per-class container restarts with explicit lifecycle ownership: either a Spring-managed `@Bean` container (paired with `@ServiceConnection` for connection properties) tied to the cached `ApplicationContext`, or a suite-level singleton container started once without `@Testcontainers`/`@Container` per-class teardown (which otherwise stops static containers between classes and breaks cached contexts). Where test isolation permits, also consider optional local reuse (`withReuse(true)` plus `~/.testcontainers.properties` `testcontainers.reuse.enable=true`).

## Kotlin-Specific Levers

- **Compiler speed**:
  - Check Kotlin version and K2 compiler adoption (default in Kotlin 2.x; can be evaluated on 1.9 where plugins allow).
  - Keep `kotlin.incremental=true` enabled and size `kotlin.daemon.jvmargs` appropriately if GC thrashing or daemon restarts occur.
- **Annotation processing (KAPT -> KSP)**:
  - Flag `kotlin-kapt` usage: migrating supported processors (Room, Moshi, Dagger/Hilt, etc.) from KAPT to **KSP** is often the single largest build speedup in Kotlin projects.
  - If KAPT is still required, check `kapt.use.worker.api=true` and `kapt.incremental.apt=true`.
- **Linting and formatting**:
  - Keep `ktlint`, Spotless, and `detekt` out of tight red/green compile-test commands; provide fast autofix targets (`ktlintFormat`, `spotlessApply`) and scoped/quiet `detekt` runs for the verification gate.
- **Coroutines and test frameworks**:
  - Replace real delays/`Thread.sleep` with `kotlinx-coroutines-test` (`runTest` virtual time).
  - Watch for slow classpath scanning or heavy reflection initialization in Kotest or MockK during single-test runs.

## Java-Specific Levers

- **Incremental `javac` and annotation processors**:
  - Keep incremental compilation active and isolate heavy annotation processors (Lombok, MapStruct, Dagger, Immutables) into focused modules so small edits do not reprocess the entire codebase.
  - Use Gradle/Maven **Java toolchains** to pin and reuse the JDK consistently, and `--release` to lock the target API and bytecode level for deterministic compilation.
- **Static analysis scoping**:
  - Keep Checkstyle, SpotBugs, PMD, and ErrorProne in `check`/`verify`/CI or scoped module targets rather than every single-test run.
- **JUnit 5 parallelism**:
  - Consider `junit.jupiter.execution.parallel.enabled=true` selectively for stateless unit suites (never blindly on shared-database integration suites).

## Common Agentic Traps

- Documenting `./gradlew build`, `./gradlew clean build`, or `mvn clean verify` as the primary dev check: `clean` destroys incremental state, while `build`/`verify` can run packaging, coverage, static analysis, and integration suites when configured in the task graph or lifecycle. Inspect the project's actual task graph before recommending narrower tasks.
- Unconfigured or mismatched Gradle daemon settings (disabled daemon, changing JVM args/env vars across shells, or mismatched toolchains) causing repeated cold JVM startups. Verify daemon reuse and toolchain configuration before attributing slowdowns to cold starts.
