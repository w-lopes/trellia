use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct HarnessDef {
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct HarnessConfig {
    pub default: String,
    pub defs: HashMap<String, HarnessDef>,
}

impl Default for HarnessConfig {
    fn default() -> Self {
        let mut defs = HashMap::new();
        defs.insert(
            "qwen".to_string(),
            HarnessDef {
                command: "qwen".to_string(),
                args: vec![
                    "-p".to_string(),
                    "{prompt}".to_string(),
                    "--yolo".to_string(),
                ],
            },
        );
        defs.insert(
            "opencode".to_string(),
            HarnessDef {
                command: "opencode".to_string(),
                args: vec!["run".to_string(), "{prompt}".to_string()],
            },
        );
        defs.insert(
            "claude".to_string(),
            HarnessDef {
                command: "claude".to_string(),
                args: vec![
                    "-p".to_string(),
                    "{prompt}".to_string(),
                    "--dangerously-skip-permissions".to_string(),
                ],
            },
        );
        HarnessConfig {
            default: "qwen".to_string(),
            defs,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct LlmConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub validate_model: String,
    pub max_retries: u32,
}

impl Default for LlmConfig {
    fn default() -> Self {
        LlmConfig {
            base_url: "http://localhost:11434/v1".to_string(),
            api_key: String::new(),
            model: String::new(),
            validate_model: String::new(),
            max_retries: 3,
        }
    }
}

fn default_max_concurrent_tasks() -> usize {
    1
}

fn default_locale() -> String {
    "en-us".to_string()
}

/// UI languages shipped with the app.
pub const SUPPORTED_LOCALES: &[&str] = &["en-us", "pt-br"];

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Config {
    pub port: u16,
    /// Maximum number of tickets the runner keeps executing at the same time.
    #[serde(default = "default_max_concurrent_tasks")]
    pub max_concurrent_tasks: usize,
    /// Interface language for the web UI ("en-us" or "pt-br").
    #[serde(default = "default_locale")]
    pub locale: String,
    pub harness: HarnessConfig,
    pub llm: LlmConfig,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            port: 9728,
            max_concurrent_tasks: 1,
            locale: default_locale(),
            harness: HarnessConfig::default(),
            llm: LlmConfig::default(),
        }
    }
}

pub fn config_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        PathBuf::from(xdg).join("trellia")
    } else {
        dirs_home().join(".config").join("trellia")
    }
}

fn dirs_home() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/root"))
}

pub fn config_path() -> PathBuf {
    config_dir().join("config.toml")
}

pub fn db_path() -> PathBuf {
    config_dir().join("trellia.db")
}

/// Root directory for the per-ticket git worktrees, kept under the user's
/// home directory so concurrent tasks get isolated checkouts.
pub fn worktree_root() -> PathBuf {
    config_dir().join("worktrees")
}

pub fn load() -> Result<Config> {
    let path = config_path();
    if !path.exists() {
        let cfg = Config::default();
        save(&cfg)?;
        return Ok(cfg);
    }
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("falha ao ler {}", path.display()))?;
    let cfg: Config = toml::from_str(&raw)
        .with_context(|| format!("config.toml inválido em {}", path.display()))?;
    Ok(cfg)
}

pub fn save(cfg: &Config) -> Result<()> {
    let dir = config_dir();
    fs::create_dir_all(&dir).context("falha ao criar diretório de configuração")?;
    let raw = toml::to_string_pretty(cfg)?;
    fs::write(config_path(), raw).context("falha ao escrever config.toml")?;
    Ok(())
}

pub fn validate(cfg: &Config) -> Result<()> {
    if cfg.port == 0 {
        anyhow::bail!("port deve ser > 0");
    }
    if cfg.max_concurrent_tasks == 0 {
        anyhow::bail!("max_concurrent_tasks deve ser >= 1");
    }
    if !SUPPORTED_LOCALES
        .iter()
        .any(|l| l.eq_ignore_ascii_case(&cfg.locale))
    {
        anyhow::bail!(
            "locale '{}' inválido; use um de: {}",
            cfg.locale,
            SUPPORTED_LOCALES.join(", ")
        );
    }
    if cfg.harness.defs.is_empty() {
        anyhow::bail!("nenhum harness definido");
    }
    if !cfg.harness.defs.contains_key(&cfg.harness.default) {
        anyhow::bail!(
            "harness.default '{}' não existe em harness.defs",
            cfg.harness.default
        );
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_padrao_e_valido() {
        validate(&Config::default()).unwrap();
    }

    #[test]
    fn modelo_livre_digitado_pelo_usuario_sobrevive_round_trip_toml() {
        let cfg = Config {
            llm: LlmConfig {
                base_url: "http://127.0.0.1:8080/v1".to_string(),
                api_key: "sk-teste".to_string(),
                model: "qualquer-modelo-que-o-usuario-digite".to_string(),
                validate_model: "outro-modelo/qualquer:latest".to_string(),
                max_retries: 5,
            },
            ..Config::default()
        };
        let raw = toml::to_string_pretty(&cfg).unwrap();
        let back: Config = toml::from_str(&raw).unwrap();
        assert_eq!(back.llm.model, "qualquer-modelo-que-o-usuario-digite");
        assert_eq!(back.llm.validate_model, "outro-modelo/qualquer:latest");
        validate(&back).unwrap();
    }

    #[test]
    fn modelo_vazio_ainda_e_aceito_campo_de_texto_livre() {
        let cfg = Config {
            llm: LlmConfig {
                model: String::new(),
                validate_model: String::new(),
                ..LlmConfig::default()
            },
            ..Config::default()
        };
        let raw = toml::to_string_pretty(&cfg).unwrap();
        let back: Config = toml::from_str(&raw).unwrap();
        assert_eq!(back.llm.model, "");
        assert_eq!(back.llm.validate_model, "");
        validate(&back).unwrap();
    }

    #[test]
    fn config_antigo_sem_campos_novos_carrega_com_default() {
        // config.toml antigo, escrito quando os modelos vinham de select fixo:
        // campos ausentes devem cair no Default sem quebrar o load do TOML
        let raw = r#"
port = 9728

[harness]
default = "qwen"

[harness.defs.qwen]
command = "qwen"
args = ["-p", "{prompt}"]

[llm]
base_url = "http://localhost:11434/v1"
api_key = ""
model = ""
validate_model = ""
max_retries = 3
"#;
        let cfg: Config = toml::from_str(raw).unwrap();
        assert_eq!(cfg.llm.model, "");
        assert_eq!(cfg.llm.validate_model, "");
        validate(&cfg).unwrap();
    }
}
