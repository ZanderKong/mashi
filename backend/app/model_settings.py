from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from app.config import settings

ASR_DEFAULTS = {
    "local": ("Qwen3-ASR + Nemotron", ""),
    "qwen": ("qwen-audio-3.1-asr-flash", "https://dashscope.aliyuncs.com/api/v1"),
    "volc": ("volc.seedasr.sauc.duration", "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async"),
    "gemini": ("gemini-3.8-flash", "https://generativelanguage.googleapis.com/v1beta"),
}

ASR_STRATEGIES = {"local", "cloud", "hybrid"}
CLOUD_ASR_PROVIDERS = {"qwen", "volc", "gemini"}

LLM_DEFAULTS = {
    "hunyuan": ("hy4", "https://tokenhub.tencentmaas.com/v1"),
    "deepseek": (settings.DEEPSEEK_MODEL, settings.DEEPSEEK_BASE_URL),
    "compatible": ("", "https://api.openai.com/v1"),
    "local": (settings.LOCAL_LLM_MODEL, settings.LOCAL_LLM_BASE_URL),
    "off": ("", ""),
}


class ModelEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    kind: Literal["asr", "llm"]
    provider: str = Field(max_length=20)
    model: str = Field(default="", max_length=160)
    baseUrl: str = Field(default="", max_length=400)
    apiKey: SecretStr | None = None
    clearKey: bool = False
    chunkSeconds: int = Field(default=6, ge=3, le=20)
    enableCloudAsr: bool = False
    activate: bool = True


def normalize_model_id(provider: str, model: str, url: str) -> str:
    if provider == "deepseek" and urlsplit(url).hostname == "api.deepseek.com":
        if model in {"deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash"}:
            return "deepseek-flash"
    return model


def validate_endpoint(url: str, category: str, provider: str) -> str:
    url = url.rstrip("/")
    parts = urlsplit(url)
    local = parts.hostname in {"localhost", "127.0.0.1", "::1"}
    if (parts.scheme != "https" and not (parts.scheme == "http" and local)) or not parts.hostname:
        raise ValueError("服务地址需要 HTTPS，本机服务支持 HTTP。")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("服务地址不能包含账号、查询参数或片段。")
    if category == "llm" and provider == "local" and not local:
        raise ValueError("本地大语言模型只允许连接本机地址。")
    if category == "asr" and provider == "qwen" and not (
        parts.hostname in {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"}
        or parts.hostname.endswith(".maas.aliyuncs.com")
    ):
        raise ValueError("请输入阿里云百炼的区域或工作空间 API 地址。")
    return url


TASKS = {"translation", "questions", "correction", "board", "prompt", "review"}


class ModelSettings:
    def __init__(self, path: Path | None = None):
        self.path = path or settings.DATA_DIR / "model-settings.json"
        self.data = {
            "asr": "local",
            "llm": "deepseek",
            "profiles": {},
            "enableCloudAsr": False,
            "asrStrategy": "local",
            "hybridCheckSeconds": 45,
            "cloudAsrProvider": "volc",
            "tasks": {},
        }
        try:
            saved = json.loads(self.path.read_text())
            if isinstance(saved, dict) and isinstance(saved.get("profiles"), dict):
                self.data["profiles"] = saved["profiles"]
                for kind, choices in (("asr", ASR_DEFAULTS), ("llm", LLM_DEFAULTS)):
                    if saved.get(kind) in choices:
                        self.data[kind] = saved[kind]
                self.data["enableCloudAsr"] = saved.get("enableCloudAsr") is True
                cloud_provider = saved.get("cloudAsrProvider")
                if cloud_provider in CLOUD_ASR_PROVIDERS:
                    self.data["cloudAsrProvider"] = cloud_provider
                elif self.data["asr"] in CLOUD_ASR_PROVIDERS:
                    self.data["cloudAsrProvider"] = self.data["asr"]
                else:
                    for cand in ("volc", "qwen", "gemini"):
                        if (self.data["profiles"].get(f"asr/{cand}") or {}).get("apiKey"):
                            self.data["cloudAsrProvider"] = cand
                            break
                saved_strategy = saved.get("asrStrategy")
                if saved_strategy in ASR_STRATEGIES:
                    self.data["asrStrategy"] = saved_strategy
                else:
                    self.data["asrStrategy"] = (
                        "cloud" if self.data["asr"] != "local" and self.data["enableCloudAsr"] else "local"
                    )
                raw_interval = saved.get("hybridCheckSeconds")
                if isinstance(raw_interval, (int, float)) and not isinstance(raw_interval, bool):
                    self.data["hybridCheckSeconds"] = max(15, min(300, int(round(raw_interval))))
                tasks = saved.get("tasks")
                if isinstance(tasks, dict):
                    self.data["tasks"] = {name: value for name, value in tasks.items()
                                          if name in TASKS and isinstance(value, str) and value in LLM_DEFAULTS}
        except (OSError, ValueError):
            pass

    def asr_strategy(self) -> Literal["local", "cloud", "hybrid"]:
        strategy = self.data.get("asrStrategy", "local")
        if strategy in ASR_STRATEGIES:
            return strategy
        return "cloud" if self.data["asr"] != "local" and self.data["enableCloudAsr"] else "local"

    def hybrid_check_seconds(self) -> int:
        val = self.data.get("hybridCheckSeconds", 45)
        return max(15, min(300, int(val))) if isinstance(val, (int, float)) else 45

    def cloud_asr_provider(self) -> str:
        provider = self.data.get("cloudAsrProvider")
        if provider in CLOUD_ASR_PROVIDERS:
            return provider
        if self.data["asr"] in CLOUD_ASR_PROVIDERS:
            return self.data["asr"]
        return "volc"

    def cloud_asr_profile(self) -> dict:
        return self.profile("asr", self.cloud_asr_provider())

    def _defaults(self, kind: str, provider: str) -> dict:
        model, url = (ASR_DEFAULTS if kind == "asr" else LLM_DEFAULTS)[provider]
        key = settings.DEEPSEEK_API_KEY if (kind, provider) == ("llm", "deepseek") else ""
        return {"provider": provider, "model": model, "baseUrl": url, "apiKey": key, "chunkSeconds": 6}

    def profile(self, kind: str, provider: str | None = None) -> dict:
        provider = provider or self.data[kind]
        default = self._defaults(kind, provider)
        private = self.data["profiles"].get(f"{kind}/{provider}", {})
        profile = {**default, **private}
        if kind == "asr" and provider == "volc" and "bigmodel_nostream" in str(profile.get("baseUrl", "")):
            profile["baseUrl"] = ASR_DEFAULTS["volc"][1]
        profile["model"] = normalize_model_id(provider, profile["model"], profile["baseUrl"])
        return profile

    def public(self) -> dict:
        def expose(kind, providers):
            profiles = {}
            for provider in providers:
                private = self.profile(kind, provider)
                profiles[provider] = {key: value for key, value in private.items() if key != "apiKey"}
                profiles[provider]["keyConfigured"] = bool(private["apiKey"])
            return profiles

        return {
            "asr": self.data["asr"], "llm": self.data["llm"],
            "enableCloudAsr": self.data["enableCloudAsr"],
            "asrStrategy": self.asr_strategy(),
            "hybridCheckSeconds": self.hybrid_check_seconds(),
            "cloudAsrProvider": self.cloud_asr_provider(),
            "tasks": self.data["tasks"],
            "asrProfiles": expose("asr", ASR_DEFAULTS), "llmProfiles": expose("llm", LLM_DEFAULTS),
        }

    def candidate(self, edit: ModelEdit) -> dict:
        providers = ASR_DEFAULTS if edit.kind == "asr" else LLM_DEFAULTS
        if edit.provider not in providers:
            raise ValueError("未知的模型服务。")
        current = self.profile(edit.kind, edit.provider)
        fixed = (edit.kind == "asr" and edit.provider in {"local", "volc", "gemini"}) or (
            edit.kind == "llm" and edit.provider == "off"
        )
        url = current["baseUrl"] if fixed else validate_endpoint(edit.baseUrl or current["baseUrl"], edit.kind, edit.provider)
        fixed_model = edit.kind == "asr" and edit.provider == "local"
        model = current["model"] if fixed_model else edit.model.strip()
        model = normalize_model_id(edit.provider, model, url)
        if not model and edit.provider != "off":
            raise ValueError("请输入模型 ID。")
        key = edit.apiKey.get_secret_value().strip() if edit.apiKey else ""
        if len(key) > 2048 or any(ord(character) < 32 for character in key):
            raise ValueError("API Key 格式无效。")
        if edit.clearKey:
            key = ""
        elif not key and url == current["baseUrl"]:
            key = current["apiKey"]
        return {**current, "model": model, "baseUrl": url, "apiKey": key, "chunkSeconds": edit.chunkSeconds}

    def save(self, edit: ModelEdit, profile: dict) -> dict:
        updated = {
            **self.data,
            "profiles": {**self.data["profiles"], f"{edit.kind}/{edit.provider}": profile},
        }
        if edit.activate:
            updated[edit.kind] = edit.provider
        if edit.kind == "asr":
            if edit.provider in CLOUD_ASR_PROVIDERS:
                if edit.enableCloudAsr:
                    updated["enableCloudAsr"] = True
                if edit.activate:
                    updated["cloudAsrProvider"] = edit.provider
                    if updated.get("asrStrategy") == "local" and edit.enableCloudAsr:
                        updated["asrStrategy"] = "cloud"
            elif edit.activate:
                updated["asrStrategy"] = "local"
        return self._write(updated)

    def task_profiles(self) -> dict[str, dict]:
        return {name: self.profile("llm", provider) for name, provider in self.data["tasks"].items()}

    def select(self, data: dict) -> dict:
        asr = data.get("asr", self.data["asr"])
        llm = data.get("llm", self.data["llm"])
        tasks = data.get("tasks", self.data["tasks"])
        strategy = data.get("asrStrategy")
        cloud_provider = data.get("cloudAsrProvider", self.cloud_asr_provider())
        hybrid_interval = data.get("hybridCheckSeconds", self.hybrid_check_seconds())

        if not isinstance(asr, str) or asr not in ASR_DEFAULTS or not isinstance(llm, str) or llm not in LLM_DEFAULTS:
            raise ValueError("模型组合无效。")
        if not isinstance(tasks, dict) or any(
            task not in TASKS or not isinstance(provider, str) or provider not in LLM_DEFAULTS
            for task, provider in tasks.items()
        ):
            raise ValueError("分环节模型无效。")
        if cloud_provider not in CLOUD_ASR_PROVIDERS:
            cloud_provider = self.cloud_asr_provider()
        if isinstance(hybrid_interval, (int, float)) and not isinstance(hybrid_interval, bool):
            hybrid_interval = max(15, min(300, int(round(hybrid_interval))))
        else:
            hybrid_interval = self.hybrid_check_seconds()

        if strategy is None:
            strategy = "local" if asr == "local" else "cloud"
        if strategy not in ASR_STRATEGIES:
            raise ValueError("转录识别策略无效。")

        if strategy == "local":
            asr = "local"
        elif strategy == "cloud":
            target_cloud = asr if asr in CLOUD_ASR_PROVIDERS else cloud_provider
            if not self.data["enableCloudAsr"] or not self.profile("asr", target_cloud)["apiKey"]:
                raise ValueError("请先在下方配置并授权云端转录模型（API Key）。")
            asr = target_cloud
            cloud_provider = target_cloud
        elif strategy == "hybrid":
            target_cloud = asr if asr in CLOUD_ASR_PROVIDERS else cloud_provider
            if not self.data["enableCloudAsr"] or not self.profile("asr", target_cloud)["apiKey"]:
                raise ValueError("混合校对模式需要先配置并授权一个云端转录模型。")
            asr = "local"
            cloud_provider = target_cloud

        for provider in {llm, *tasks.values()}:
            profile = self.profile("llm", provider)
            if provider not in {"off", "local"} and not profile["apiKey"] and urlsplit(profile["baseUrl"]).hostname not in {
                "localhost", "127.0.0.1", "::1",
            }:
                raise ValueError("请先填写所选供应商的 API Key。")
        return self._write({
            **self.data,
            "asr": asr,
            "llm": llm,
            "tasks": tasks,
            "asrStrategy": strategy,
            "cloudAsrProvider": cloud_provider,
            "hybridCheckSeconds": hybrid_interval,
        })

    def _write(self, updated: dict) -> dict:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(dir=self.path.parent)
        try:
            with os.fdopen(fd, "w") as output:
                json.dump(updated, output, ensure_ascii=False)
            os.replace(temp_path, self.path)
        finally:
            if os.path.exists(temp_path):
                os.unlink(temp_path)
        self.data = updated
        return self.public()
