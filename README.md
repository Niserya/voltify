# Voltify web sürümü

Uygulamayı kendi sunucunuzda çalıştırır. Müşteriler Claude hesabı açmaz ve Claude izin penceresi görmez. Yapay zekâ istekleri sunucudan, sizin API anahtarınızla yapılır; anahtar müşterinin tarayıcısına gitmez.

## Gerekenler

- **Kalıcı diski olan** küçük bir sunucu (VPS) ve üzerinde Node.js 18 veya üstü. Diski yeniden kurulumda silinen ücretsiz servislerde hesaplar ve siparişler kaybolur.
- Bir alan adı. HTTPS şarttır: kamera ve oturum onsuz çalışmaz.
- Claude API anahtarı (Claude Console, platform.claude.com). Kullanım başına ücretlidir; Console'da mutlaka harcama sınırı koyun.

## Kurulum

1. Alan adınızı sunucunun IP adresine yönlendirin.
2. Dosyaları kopyalayıp ayarları doldurun. `voltify-web` klasörünün bulunduğu yerde:

       sudo useradd --system voltify
       sudo mkdir -p /opt/voltify/data
       sudo cp -r voltify-web/. /opt/voltify/
       cd /opt/voltify
       sudo cp .env.example .env
       sudo nano .env
       sudo chown -R voltify: /opt/voltify
       sudo chmod 600 .env

3. Servisi başlatın. Sunucu yeniden açılınca da kendiliğinden çalışır:

       sudo cp voltify.service /etc/systemd/system/
       sudo systemctl enable --now voltify
       sudo systemctl status voltify

   Servis açılmazsa `which node` çıktısını `voltify.service` içindeki `/usr/bin/node` yerine yazın.

4. [Caddy](https://caddyserver.com) kurun. `Caddyfile` içindeki `alanadiniz.com` yerine alan adınızı yazıp `/etc/caddy/Caddyfile` olarak kaydedin, sonra `sudo systemctl reload caddy`. HTTPS sertifikasını Caddy alır.

## İlk deneme (satışa açmadan önce)

1. Siteyi açın, "Zaten hesabım var" deyip `OWNER_EMAIL` ile girin.
2. Telefondan yeni bir müşteri hesabı açın, fotoğraflı bir tahmin alın, teklifte güncel fiyat aramasını deneyin.
3. Aynı müşteriyle sipariş oluşturup "Ödemeyi yaptım" deyin.
4. Kendi hesabınızda **Hesap > Ödeme bildirimleri** bölümünden onaylayın. Bu bölümü yalnızca siz görürsünüz.

Bu paket sahte bir yapay zekâ servisiyle denendi, gerçek API anahtarıyla henüz denenmedi. 2. adımı atlamayın.

## WhatsApp

Ödeme bağlantısı talepleri ve dekontlar 0554 402 09 44 numarasına gelir. Müşteri düğmeye basınca WhatsApp hazır mesajla açılır; mesaj ancak müşteri "gönder" deyince size ulaşır. Numarayı değiştirmek için `.env` içine `CONTACT_WHATSAPP` yazın.

## Ödeme kayıtları

Onayladığınız her ödeme `data/payments.jsonl` dosyasına bir satır olarak yazılır (sipariş kodu, tutar, gönderen). Gün sonunda hesap ekstresiyle karşılaştırın ve e-Arşiv faturasını kesin.

## Maliyet

Aşağıdakiler ölçüm değil, kaba tahmindir:

- Fotoğraflı tahmin: yaklaşık 0,02–0,05 $.
- Güncel fiyat araması: daha pahalı, tek aramada 0,10–0,20 $ olabilir.
- Sunucu ve alan adı ücreti ayrıca.

Bir abone günlük sınırı her gün sonuna kadar kullanırsa size maliyeti aylık ücreti aşabilir. İlk ay Console'dan gerçek harcamayı izleyip `.env` içindeki sınırları ayarlayın. Sınırı değiştirdikten sonra `sudo systemctl restart voltify`.

## Bakım

- **Yedek:** `/opt/voltify/data` klasörünü her gün başka bir yere kopyalayın. Müşteri verisi içerir, yedekleri gizli tutun.
- **Müşteri şifresini unuttuysa:** `cd /opt/voltify && sudo -u voltify node server.js reset-password musteri@ornek.com` yeni bir şifre yazdırır.
- **Güncelleme:** `server.js`, `app-data.json` ve `public/` klasörünü değiştirip servisi yeniden başlatın. `.env` ve `data/` yerinde kalır.
- **Hata arama:** `sudo journalctl -u voltify -n 100`
- Caddy yerine başka bir vekil sunucu başka bir makinede çalışıyorsa `.env` dosyasına `TRUST_PROXY=1` ve `HOST=0.0.0.0` ekleyin.

## Bilmeniz gereken eksikler

- E-posta doğrulaması ve e-postayla şifre sıfırlama yok.
- Yasal metinler taslaktır; avukata kontrol ettirin. Veriler yapay zekâ için yurt dışına gittiğinden KVKK standart sözleşmesi ve ETBİS kaydı gerekip gerekmediğini de sorun.
- Sayfa yazı tipini Google Fonts'tan yükler.
- Güvenlik kontrolünü uygulamayı yazan yaptı; bağımsız bir denetimden geçmedi.
