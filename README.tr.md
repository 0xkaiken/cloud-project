# BulletinFlow — AWS Üzerinde Zamanlanmış Sunucusuz AI Bülten İş Hattı

> **Diller:** [English](README.md) | Türkçe

**BulletinFlow**, **TypeScript + AWS CDK** ile geliştirilmiş, olay güdümlü (event-driven) ve sunucusuz bir AI bülten işleme hattıdır. İzinli bir RSS/Atom/JSON kaynağından teknik bültenleri düzenli aralıklarla toplar, mükerrer kayıtları idempotent biçimde eler, katı şema doğrulamasıyla sınıflandırıp özetler, düşük güvenli/belirsiz kayıtları insan inceleme listesine (`NEEDS_REVIEW`) yönlendirir, kalıcı hataları Hata Kuyruğu'na (DLQ) ayırır ve CloudWatch EMF metrikleri üretir.

Projenin tamamı **yerelde %100 ücretsiz ($0 AWS maliyeti)** çalışır (hata enjeksiyonlu CLI demosu, altın veri setli AI değerlendirme paketi, yerel Operasyon & İnceleme Konsolu, `cdk synth` ve CDK altyapı testleri); istendiğinde tek komutla canlı AWS pilotuna hazırdır.

![BulletinFlow Operasyon ve İnceleme Konsolu Demosu](docs/assets/demo.gif)

---

## Mimari

```mermaid
flowchart LR
    EB[EventBridge Scheduler] --> INGEST[Toplama Lambda'sı\nRSS/Atom/JSON + İzin Listesi]
    INGEST -->|Mükerrer Kontrolü| DDB[(DynamoDB\nKoşullu Yazma)]
    INGEST -->|Yeni Kayıtlar| SQS[SQS Ana Kuyruk]
    SQS -->|Kısmi Batch Hatası| PROC[İşleme Lambda'sı\nBedrock / Mock LLM + Zod]
    SQS -.->|maxReceiveCount = 3| DLQ[SQS Hata Kuyruğu]
    DLQ --> ALARM[CloudWatch Alarmları]
    PROC -->|PROCESSED veya NEEDS_REVIEW| DDB
    PROC -->|JSON Loglar + EMF Metrikleri| CW[CloudWatch Panosu]
```

### Öne Çıkan Mühendislik Özellikleri
- **İdempotentlik & Mükerrer Engelleme**: Deterministik bileşik anahtar (`sourceId + externalId`) ve içerik özeti (`contentHash`), DynamoDB `ConditionExpression: attribute_not_exists(pk)` ile korunur; aynı kayıt tekrar geldiğinde ikinci çıktı üretilmez.
- **Hata Dayanıklılığı & DLQ İzolasyonu**: Geçici hatalar SQS kısmi batch hata bildirimi (`ReportBatchItemFailures`) ile otomatik yeniden denenir; deneme limiti (`maxReceiveCount = 3`) dolan kalıcı hatalar DLQ'ya aktarılır ve tek tıkla yeniden işlenebilir (replay).
- **Yapılandırılmış AI Çıktısı & Otomatik Şema Onarımı**: Her model yanıtı **Zod** şemasıyla (`category`, `confidence`, `summary`, `keyTakeaways`, `tags`, `reasoning`) doğrulanır; bozuk şemada 1 kez otomatik onarım denemesi yapılır; güven skoru `< 0.75` veya `unclassified` olan kayıtlar `NEEDS_REVIEW` durumuna alınır.
- **Değiştirilebilir LLM Katmanı**: Sıfır maliyetli deterministik `MockLlmProvider`, en az yetkili IAM politikasına sahip **Amazon Bedrock** (`ConverseCommand`) adaptörü ve isteğe bağlı OpenAI uyumlu HTTP adaptörü.
- **AI Değerlendirme (Eval) Paketi**: 18 örnekli altın veri seti (`npm run eval`) ile kategori doğruluğu, şema uyumu ve inceleme yönlendirme hassasiyeti/duyarlılığı CI kapısı olarak ölçülür.
- **Kod Olarak Altyapı (IaC) & Altyapı Testleri**: TypeScript **AWS CDK** yığını (EventBridge Scheduler, ARM64 Node 22 Lambda'lar, SQS + DLQ, GSI'lı DynamoDB, Bedrock IAM, CloudWatch Panosu ve Alarmları) `aws-cdk-lib/assertions` testleriyle doğrulanır.

---

## Hızlı Başlangıç ($0 AWS Maliyeti)

**Node.js 20+** gerektirir.

```bash
npm install

# 1. Hata enjeksiyonlu uçtan uca demo (mükerrer eleme + geçici 429 retry + DLQ + insan incelemesi + idempotent 2. koşu)
npm run demo:chaos

# 2. Altın veri setli AI değerlendirme karnesi
npm run eval

# 3. Yerel Operasyon & İnceleme Konsolunu başlat (http://127.0.0.1:4173)
npm run ui
```

### Doğrulama & Altyapı Komutları
```bash
npm run typecheck   # Katı TypeScript tip kontrolü
npm run lint        # ESLint
npm test            # Birim, entegrasyon, API, AI eval ve CDK altyapı testleri
npm run cdk:synth   # CloudFormation şablonunu yerelde üret (AWS hesabı gerekmez)
```

---

## Yerel Operasyon & İnceleme Konsolu

`npm run ui` komutunu çalıştırıp `http://127.0.0.1:4173` adresini açarak:
- **Hata enjeksiyonu seçenekleriyle** (Geçici 429 Retry, Poison Pill → DLQ, Düşük Güven → İnceleme) iş hattını canlı tetikleyebilirsiniz.
- **İşlenen Bültenleri** güven skoru, özet, etiket, model/prompt sürümü ve deneme sayısıyla inceleyebilirsiniz.
- **İnsan İnceleme Kuyruğundaki (`NEEDS_REVIEW`)** kayıtları kategori güncelleyerek onaylayabilir veya reddedebilirsiniz.
- **DLQ** kayıtlarını inceleyip tek tıkla yeniden işleme (Replay) alabilirsiniz.
- **18 örnekli AI Eval** sonucunu ve **Koşu Geçmişi / Gecikme Metriklerini** görüntüleyebilirsiniz.

---

## Belgeler
- [Mimari ve Maliyet Analizi](docs/ARCHITECTURE.md)
- [İsteğe Bağlı Canlı AWS Pilotu ve Temizleme Rehberi](docs/AWS_PILOT_GUIDE.md)
