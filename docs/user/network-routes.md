---
type: how-to
audience: user
---

# Send some traffic through a route

A route sends one kind of Stack traffic through a proxy you already run. This can hide your home address from a site or keep a download from showing your home address.

The Stack never starts or controls the VPN. A route that is down sends nothing.

## Add a proxy

You need a running HTTP proxy. Add its name and address under **Network routes**. For example, name it `vpn-one` and use `http://192.0.2.10:8888`. If the proxy needs a login, enter its user name and password in the login fields. Do not put them in the address.

Choose **Test**. It checks four things:

1. The proxy answers.
2. A site loads through it.
3. If you saved a login, the proxy needs it.
4. The proxy's home-network address does not answer through it. A quiet answer is not proof that the network is blocked.

## Choose what uses the route

Add a rule for a kind of traffic, such as **Podcast episodes** or **Web searches**, and choose `vpn-one`. Or choose a route for one download when you start that job. Traffic with no matching rule uses the default route, which is direct unless you changed it.

If you run gluetun, this example exposes its HTTP proxy only on this computer at port 8888. Replace every `PLACEHOLDER` value. The provider user name and password are secrets; keep them as placeholders until you enter your own values.

```yaml
services:
  vpn:
    image: qmcgaw/gluetun:PLACEHOLDER_VERSION
    cap_add:
      - NET_ADMIN
    devices:
      - /dev/net/tun:/dev/net/tun
    environment:
      VPN_SERVICE_PROVIDER: PLACEHOLDER_PROVIDER
      OPENVPN_USER: PLACEHOLDER_SECRET_PROVIDER_USER
      OPENVPN_PASSWORD: PLACEHOLDER_SECRET_PROVIDER_PASSWORD
      FIREWALL_OUTBOUND_SUBNETS: ""
    ports:
      - 127.0.0.1:8888:8888
```

Do not add your home network to `FIREWALL_OUTBOUND_SUBNETS`. Leave it empty as shown. If you need an example address while editing a test setup, use a documentation range such as `192.0.2.0/24`, not your home network.

Still need help? Ask the person who runs your proxy to check its address and login.
